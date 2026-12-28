//! Native Rust managed Suwayomi (Mihon) & Anime Engine (Aniyomi) JVM lifecycle + GraphQL/HTTP clients.
//!
//! Uses Java 21 Generational ZGC + uncommit flags
//! (`-Xms32m -Xmx256m -XX:+UseZGC -XX:+ZGenerational -XX:+ZUncommit -XX:ZUncommitDelay=30 -XX:MaxMetaspaceSize=128m`),
//! lazy-boot standby (0 MB RAM when idle), 10-minute idle auto-sleep, and unlimited-duration streaming
//! downloads with cancellation support.

use crate::{crypto, db, downloads, engine_filters, extensions, ssrf};
use base64::Engine as _;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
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
    state: String, // "not-installed" | "downloading" | "stopped" | "starting" | "running" | "error"
    error: Option<String>,
    last_lines: VecDeque<String>,
    last_used: Instant,
    download_step: Option<String>,
    download_received: u64,
    download_total: Option<u64>,
    cancel_download: Option<Arc<AtomicBool>>,
    available_update: Option<Value>,
    live_url: Option<String>,
    live_token: Option<String>,
}

impl ManagedProc {
    fn new(installed: bool) -> Self {
        Self {
            child: None,
            process_gate: Arc::new(Mutex::new(())),
            startup: None,
            log_owner: None,
            stops_in_progress: 0,
            state: if installed { "stopped" } else { "not-installed" }.to_string(),
            error: None,
            last_lines: VecDeque::with_capacity(60),
            last_used: Instant::now(),
            download_step: None,
            download_received: 0,
            download_total: None,
            cancel_download: None,
            available_update: None,
            live_url: None,
            live_token: None,
        }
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
            self.last_used = Instant::now();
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

fn find_file_recursive(dir: &Path, max_depth: usize, pred: &dyn Fn(&Path) -> bool) -> Option<PathBuf> {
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

fn find_java_in_dir(dir: &Path) -> Option<PathBuf> {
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

fn is_java_21_or_newer(java: &Path) -> bool {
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

fn find_java_system() -> Option<PathBuf> {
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

fn read_json_file(path: &Path) -> Option<Value> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
}

fn find_suwayomi_jar(dir: &Path) -> Option<(PathBuf, String, Option<String>)> {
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

fn platform_proma_asset_name() -> Option<&'static str> {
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
fn find_proma_engines_bin(dir: &Path) -> Option<PathBuf> {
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

fn find_anime_jars(dir: &Path) -> Option<(PathBuf, Option<PathBuf>, String, Option<String>)> {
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

fn write_standby_json(path: &Path, val: &Value) {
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

fn is_loopback_http_url(url: &str) -> bool {
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.eq_ignore_ascii_case("localhost") || h == "127.0.0.1" || h == "::1"))
        .unwrap_or(false)
}

fn extract_suwayomi_pkg_from_icon_url(raw: &str) -> Option<String> {
    let (_, tail) = raw.split_once("/extension/icon/")?;
    let seg = tail.split(['?', '#']).next().unwrap_or("").trim();
    let trimmed = seg.strip_suffix(".png").unwrap_or(seg);
    if trimmed.is_empty() || trimmed.ends_with(".apk") || !trimmed.contains('.') {
        return None;
    }
    Some(trimmed.to_string())
}

fn read_cached_suwayomi_sources(suw_dir: &Path) -> Vec<Value> {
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

fn read_cached_suwayomi_extensions(suw_dir: &Path) -> Vec<Value> {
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

fn read_cached_anime_extensions(anime_dir: &Path) -> Vec<Value> {
    match read_json_file(&anime_dir.join("cached-extensions.json")) {
        Some(Value::Array(arr)) => arr,
        _ => vec![],
    }
}

fn strip_java_stack_trace(raw: &str) -> &str {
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

fn strip_exception_class_prefix(line: &str) -> &str {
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

fn extract_suwayomi_graphql_error(data: &Value) -> Option<String> {
    let errors = data.get("errors")?.as_array()?;
    let raw = errors
        .iter()
        .filter_map(|e| e.get("message").and_then(|v| v.as_str()))
        .find(|m| !m.trim().is_empty())?;
    let lower = raw.to_ascii_lowercase();
    if lower.contains("cef is disabled") {
        return Some(
            "This source needs Suwayomi's WebView (KCEF) to pass a site check. Turn on Cloudflare bypass in Settings › Extensions › Extension engine and restart the engine."
                .to_string(),
        );
    }
    if lower.contains("cloudflare bypass currently disabled") {
        return Some(
            "This site wants a Cloudflare check. Turn on Cloudflare bypass in Settings › Extensions › Extension engine and try again."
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

fn read_suwayomi_conf_port(data_dir: &Path) -> Option<u16> {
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

fn read_suwayomi_conf_auth(data_dir: &Path) -> Option<(String, String)> {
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

fn random_hex_token() -> String {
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

fn file_sha256_hex(path: &Path) -> Option<String> {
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

fn adoptium_jre_url() -> Option<(&'static str, &'static str)> {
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

async fn stream_download_to_file(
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

fn unpack_zip_archive(zip_path: &Path, target_dir: &Path) -> Result<(), String> {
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

fn sanitize_version_segment(raw: &str) -> Result<String, String> {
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

fn verify_file_sha256(path: &Path, expected_hex: &str, label: &str) -> Result<(), String> {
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

async fn resolve_github_asset_sha256(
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

async fn resolve_adoptium_jre_metadata(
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

async fn ensure_bundled_jre(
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
        let ani_installed = find_anime_jars(&ani_dir).is_some();

        // Dedicated download client with NO total timeout (only connect + per-chunk read timeout)
        // so 50–150 MB JAR/JRE downloads never fail mid-stream.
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
                        let mut g = self.suwayomi.lock().await;
                        if g.state == "running" {
                            g.last_used = Instant::now();
                        }
                        return Ok((base, u, p));
                    }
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
    pub(crate) fn suwayomi_image_request(&self, url: &url::Url) -> Option<reqwest::RequestBuilder> {
        let (base, username, password) = self.active_suwayomi_endpoint()?;
        let base = url::Url::parse(&base).ok()?;
        if !matches!(base.scheme(), "http" | "https")
            || url.origin() != base.origin()
            || !url.username().is_empty()
            || url.password().is_some()
            || !url.path().starts_with(&format!("{}/api/v1/", base.path().trim_end_matches('/')))
        {
            return None;
        }
        let mut request = self.http.get(url.clone());
        if let (Some(user), Some(pass)) = (username, password) {
            request = request.basic_auth(user, Some(pass));
        }
        Some(request)
    }

    pub async fn suwayomi_engine_status(&self) -> Value {
        let dir = self.suwayomi_dir();
        let jar_info = find_suwayomi_jar(&dir);
        let s = self.load_suwayomi_settings();
        let mut g = self.suwayomi.lock().await;
        g.refresh_child(jar_info.is_some());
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

    async fn start_managed_engine(&self, engine: ManagedEngine) -> Result<(), String> {
        let installed = self.managed_installed(engine);
        let admission = {
            let mut proc = self.managed_proc(engine).lock().await;
            if proc.refresh_child(installed) && matches!(engine, ManagedEngine::Anime) {
                let _ = std::fs::remove_file(self.anime_dir().join("anime-engine.pid"));
            }
            proc.admit_start()?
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
                    state.last_used = Instant::now();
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
                if !is_running || state.last_used.elapsed() < Duration::from_secs(IDLE_SLEEP_SECS) {
                    return;
                }
            }
            if let Some(ref flag) = state.cancel_download {
                flag.store(true, Ordering::Relaxed);
            }
            state.stops_in_progress += 1;
            state.cancel_start();
            state.process_gate.clone()
        };

        let _process_guard = gate.lock().await;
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

    pub async fn start_suwayomi(&self) -> Result<Value, String> {
        self.start_managed_engine(ManagedEngine::Suwayomi).await?;
        Ok(self.suwayomi_engine_status().await)
    }

    async fn wait_for_peer_suwayomi(
        &self,
        dir: &Path,
        startup: &Startup,
        max_wait: Duration,
        require_pid_alive: bool,
    ) -> Option<String> {
        let deadline = Instant::now() + max_wait;
        let mut tick = tokio::time::interval(Duration::from_millis(500));
        loop {
            tick.tick().await;
            if !self.suwayomi.lock().await.is_current_start(startup) {
                return None;
            }
            let poll_port = read_suwayomi_conf_port(dir).unwrap_or(SUWAYOMI_PORT);
            let base = format!("http://127.0.0.1:{poll_port}");
            let auth = read_suwayomi_conf_auth(dir);
            if self.probe_suwayomi_endpoint(&base, auth.as_ref()).await {
                return Some(base);
            }
            if Instant::now() >= deadline || (require_pid_alive && !suwayomi_peer_pid_alive(dir)) {
                return None;
            }
        }
    }

    async fn run_suwayomi_start(&self, startup: &Startup, gate: &Mutex<()>) -> Result<(String, Option<String>), String> {
        let process_guard = gate.lock().await;
        if !self.suwayomi.lock().await.is_current_start(startup) {
            return Err("Suwayomi startup was stopped.".to_string());
        }
        let dir = self.suwayomi_dir();
        let (jar, _, _) = find_suwayomi_jar(&dir).ok_or("Suwayomi engine is not installed yet.")?;
        let java = self
            .resolve_java(&dir, &self.anime_dir())
            .ok_or("Java 21 runtime not found. Reinstall the engine to download Java 21.")?;

        // Persist mode="built-in" so GraphQL endpoints and Node server know the built-in engine is active.
        let mut settings = self.load_suwayomi_settings();
        if settings.mode != "built-in" && settings.mode != "engine" {
            settings.mode = "built-in".to_string();
            settings.url = format!("http://127.0.0.1:{SUWAYOMI_PORT}");
            self.save_suwayomi_settings(&settings);
        }

        let data_root = dir.join("data");
        let _ = std::fs::create_dir_all(&data_root);
        let conf_auth = read_suwayomi_conf_auth(&dir);
        let target_port = read_suwayomi_conf_port(&dir).unwrap_or(SUWAYOMI_PORT);

        // If another local server (e.g., Node in `npm run dev:all`) already started or is booting
        // Suwayomi on this shared data folder, adopt that live loopback endpoint instead of
        // spawning a second JVM that collides on H2 `database.mv.db` (exit code 8 / LocalSourceSetupFailure).
        let existing_base = format!("http://127.0.0.1:{target_port}");
        if self.probe_suwayomi_endpoint(&existing_base, conf_auth.as_ref()).await {
            return Ok((existing_base, None));
        }
        if suwayomi_peer_pid_alive(&dir) {
            drop(process_guard);
            if let Some(peer_base) = self
                .wait_for_peer_suwayomi(&dir, startup, Duration::from_secs(35), true)
                .await
            {
                return Ok((peer_base, None));
            }
            if !self.suwayomi.lock().await.is_current_start(startup) {
                return Err("Suwayomi startup was stopped.".to_string());
            }
            // Peer exited before answering; re-acquire the gate and start our own JVM below.
            let re_guard = gate.lock().await;
            return self
                .spawn_suwayomi_child(
                    startup,
                    re_guard,
                    &dir,
                    &data_root,
                    &jar,
                    &java,
                    &settings,
                    conf_auth,
                )
                .await;
        }

        self.spawn_suwayomi_child(
            startup,
            process_guard,
            &dir,
            &data_root,
            &jar,
            &java,
            &settings,
            conf_auth,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn spawn_suwayomi_child(
        &self,
        startup: &Startup,
        process_guard: tokio::sync::MutexGuard<'_, ()>,
        dir: &Path,
        data_root: &Path,
        jar: &Path,
        java: &Path,
        settings: &SuwayomiSettings,
        conf_auth: Option<(String, String)>,
    ) -> Result<(String, Option<String>), String> {
        let target_port = read_suwayomi_conf_port(dir).unwrap_or(SUWAYOMI_PORT);
        let enable_kcef = settings.cloudflare_bypass && !cfg!(target_os = "macos");
        let clearance_url = self.clearance.start().await.ok();
        let xmx_flag = format!(
            "-Xmx{}m",
            settings.memory_mb.clamp(MIN_SUWAYOMI_MEMORY_MB, MAX_SUWAYOMI_MEMORY_MB)
        );
        let mut cmd = Command::new(java);
        cmd.current_dir(data_root)
            .args([
                "-Xms32m",
                xmx_flag.as_str(),
                "-XX:+UseZGC",
                "-XX:+ZGenerational",
                "-XX:+ZUncommit",
                "-XX:ZUncommitDelay=30",
                "-XX:MaxMetaspaceSize=128m",
            ]);
        if !enable_kcef {
            cmd.arg("-Djava.awt.headless=true");
        }
        cmd.args([
                &format!("-Dsuwayomi.tachidesk.config.server.rootDir={}", data_root.display()),
                &format!("-Dsuwayomi.tachidesk.config.server.port={target_port}"),
                "-Dsuwayomi.tachidesk.config.server.ip=127.0.0.1",
                "-Dsuwayomi.tachidesk.config.server.webUIEnabled=false",
                "-Dsuwayomi.tachidesk.config.server.systemTrayEnabled=false",
                "-Dsuwayomi.tachidesk.config.server.initialOpenInBrowserEnabled=false",
                &format!("-Dsuwayomi.tachidesk.config.server.kcefEnabled={enable_kcef}"),
            ]);
        if let Some(ref url) = clearance_url {
            cmd.args([
                "-Dsuwayomi.tachidesk.config.server.flareSolverrEnabled=true",
                &format!("-Dsuwayomi.tachidesk.config.server.flareSolverrUrl={url}"),
                "-Dsuwayomi.tachidesk.config.server.flareSolverrTimeout=120",
            ]);
        }
        cmd.arg("-jar")
            .arg(jar)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let spawned_pid: Option<u32>;
        {
            let mut g = self.suwayomi.lock().await;
            if !g.is_current_start(startup) {
                return Err("Suwayomi startup was stopped.".to_string());
            }
            let mut child = cmd.spawn().map_err(|e| format!("Failed to start Suwayomi JVM: {e}"))?;
            spawned_pid = child.id();
            if let Some(stdout) = child.stdout.take() {
                drain_engine_lines(stdout, self.suwayomi.clone(), startup.clone(), None);
            }
            if let Some(stderr) = child.stderr.take() {
                drain_engine_lines(stderr, self.suwayomi.clone(), startup.clone(), None);
            }
            g.child = Some(child);
        }
        drop(process_guard);

        let ready = async {
            let mut tick = tokio::time::interval(Duration::from_millis(500));
            loop {
                tick.tick().await;
                let poll_port = read_suwayomi_conf_port(dir).unwrap_or(target_port);
                let base = format!("http://127.0.0.1:{poll_port}");
                let url = format!("{base}/api/graphql");
                let auth = read_suwayomi_conf_auth(dir).or_else(|| conf_auth.clone());
                let mut req = self.http.post(&url)
                    .timeout(Duration::from_secs(3))
                    .json(&json!({ "query": "{ aboutServer { name version } }" }));
                if let Some((ref user, ref password)) = auth {
                    req = req.basic_auth(user, Some(password));
                }
                if let Ok(resp) = req.send().await {
                    if resp.status().is_success() || resp.status().as_u16() == 401 {
                        return Ok((base, None));
                    }
                }
            }
        };
        let outcome = tokio::select! {
            result = tokio::time::timeout(Duration::from_secs(90), ready) => {
                result.map_err(|_| "Suwayomi took too long to start".to_string())?
            }
            error = watch_starting_child(&self.suwayomi, startup) => Err(error),
            result = wait_start(startup.subscribe()) => {
                result.and(Err("Suwayomi startup was stopped.".to_string()))
            }
        };

        // Write `engine.pid` only after our child actually won startup and is answering, so we
        // never clobber a peer server's live PID on an H2 database lock race.
        if outcome.is_ok() {
            if let Some(pid) = spawned_pid {
                let pid_payload = json!({
                    "pid": pid,
                    "jar": jar.to_string_lossy(),
                    "dataDir": data_root.to_string_lossy(),
                });
                if let Ok(raw) = serde_json::to_string(&pid_payload) {
                    let _ = std::fs::write(dir.join("engine.pid"), raw);
                }
            }
        }

        // Race-condition recovery: if a peer server started Suwayomi on the same data dir right as
        // we spawned, our child exits with code 8 (LocalSourceSetupFailure) because H2 locked
        // `database.mv.db`. Clear our dead child and adopt the live peer once it finishes booting.
        if let Err(ref err_msg) = outcome {
            let lock_exit = err_msg.contains("exit code: 8")
                || err_msg.contains("LocalSourceSetupFailure")
                || err_msg.contains("database.mv.db");
            if lock_exit {
                {
                    let mut g = self.suwayomi.lock().await;
                    let _ = g.child.take();
                }
                if let Some(peer_base) = self
                    .wait_for_peer_suwayomi(dir, startup, Duration::from_secs(20), false)
                    .await
                {
                    return Ok((peer_base, None));
                }
            }
        }

        outcome
    }

    pub async fn stop_suwayomi(&self) -> Value {
        self.stop_managed_engine(ManagedEngine::Suwayomi, false).await;
        self.suwayomi_engine_status().await
    }

    pub async fn cancel_suwayomi_download(&self) -> Value {
        let mut g = self.suwayomi.lock().await;
        if let Some(ref flag) = g.cancel_download {
            flag.store(true, Ordering::Relaxed);
        }
        if g.state == "downloading" {
            g.download_step = None;
            g.state = if find_suwayomi_jar(&self.suwayomi_dir()).is_some() {
                "stopped"
            } else {
                "not-installed"
            }
            .to_string();
        }
        drop(g);
        self.suwayomi_engine_status().await
    }

    pub async fn check_suwayomi_updates(&self) -> Value {
        let current_ver = find_suwayomi_jar(&self.suwayomi_dir()).map(|(_, ver, _)| ver);
        if let Ok(resp) = self
            .public_http
            .get(SUWAYOMI_RELEASES_API)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
        {
            if let Ok(rel) = resp.json::<Value>().await {
                if let Some(tag) = rel.get("tag_name").and_then(|v| v.as_str()) {
                    let norm_tag = tag.trim_start_matches('v');
                    let update = match current_ver.as_deref() {
                        Some(cur) if cur.trim_start_matches('v') != norm_tag => {
                            Some(json!({ "server": tag, "version": tag }))
                        }
                        _ => None,
                    };
                    self.suwayomi.lock().await.available_update = update;
                }
            }
        }
        self.suwayomi_engine_status().await
    }

    pub async fn set_suwayomi_cloudflare_bypass(&self, enabled: bool) -> Value {
        let mut s = self.load_suwayomi_settings();
        s.cloudflare_bypass = enabled;
        self.save_suwayomi_settings(&s);
        self.suwayomi_engine_status().await
    }

    pub async fn install_suwayomi(&self) -> Result<Value, String> {
        let dir = self.suwayomi_dir();
        let sibling_dir = self.anime_dir();
        let _ = std::fs::create_dir_all(&dir);
        let cancel = {
            let mut g = self.suwayomi.lock().await;
            match g.reserve_install("server")? {
                Some(flag) => flag,
                None => {
                    drop(g);
                    return Ok(self.suwayomi_engine_status().await);
                }
            }
        };
        let http = self.public_http.clone();
        let dl_http = self.download_http.clone();
        let suw_ref = Arc::clone(&self.suwayomi);
        let mgr = self.clone();

        tokio::spawn(async move {
            let res: Result<(), String> = async {
                let rel: Value = http
                    .get(SUWAYOMI_RELEASES_API)
                    .header("Accept", "application/vnd.github+json")
                    .send()
                    .await
                    .map_err(|e| format!("Fetch release: {e}"))?
                    .json()
                    .await
                    .map_err(|e| format!("Parse release: {e}"))?;
                let tag = sanitize_version_segment(
                    rel.get("tag_name")
                        .and_then(|v| v.as_str())
                        .ok_or("Missing release tag_name")?,
                )?;
                let assets = rel
                    .get("assets")
                    .and_then(|v| v.as_array())
                    .ok_or("Release has no assets")?;
                let asset = assets
                    .iter()
                    .find(|a| {
                        a.get("name")
                            .and_then(|n| n.as_str())
                            .is_some_and(|n| n.ends_with(".jar"))
                    })
                    .ok_or("No Suwayomi .jar asset found in latest release")?;
                let dl_url = asset
                    .get("browser_download_url")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing download URL")?;
                let expected_sha = resolve_github_asset_sha256(&http, assets, asset).await;

                let jar_dest = dir.join("server").join(&tag).join("Suwayomi-Server.jar");
                stream_download_to_file(&dl_http, dl_url, &jar_dest, "server", &suw_ref, &cancel)
                    .await?;
                if let Some(ref sha) = expected_sha {
                    verify_file_sha256(&jar_dest, sha, "Suwayomi-Server.jar")?;
                }

                let runtime_ver =
                    ensure_bundled_jre(&http, &dl_http, &dir, &sibling_dir, &suw_ref, &cancel)
                        .await?;

                let rec = json!({
                    "active": { "server": tag, "runtime": runtime_ver },
                    "previous": Value::Null,
                    "memoryMb": 256,
                    "startWithServer": true,
                    "autoUpdate": true,
                });
                let _ = tokio::fs::write(
                    dir.join("engine.json"),
                    serde_json::to_string_pretty(&rec).unwrap_or_default(),
                )
                .await;
                Ok(())
            }
            .await;

            let installed = find_suwayomi_jar(&dir).is_some();
            let startup = suw_ref.lock().await.finish_install(res, installed);
            if let Some(startup) = startup {
                mgr.launch_managed_engine(ManagedEngine::Suwayomi, startup);
            }
        });
        Ok(self.suwayomi_engine_status().await)
    }

    pub async fn remove_suwayomi(&self, keep_data: bool) -> Value {
        let _ = self.stop_suwayomi().await;
        let dir = self.suwayomi_dir();
        if keep_data {
            for part in ["server", "runtime", "logs", "engine.json"] {
                let p = dir.join(part);
                if p.is_dir() {
                    let _ = std::fs::remove_dir_all(&p);
                } else if p.is_file() {
                    let _ = std::fs::remove_file(&p);
                }
            }
        } else {
            let _ = std::fs::remove_dir_all(&dir);
        }
        let mut g = self.suwayomi.lock().await;
        g.state = "not-installed".to_string();
        g.error = None;
        drop(g);
        self.suwayomi_engine_status().await
    }

    pub async fn test_suwayomi_connection(&self) -> Result<Value, String> {
        let (base, user, pass) = self.ensure_suwayomi_endpoint().await?;
        let mut req = self
            .http
            .post(format!("{base}/api/graphql"))
            .json(&json!({
                "query": "query { aboutServer { name version } sources { nodes { id } } }"
            }));
        if let (Some(u), Some(p)) = (user, pass) {
            req = req.basic_auth(u, Some(p));
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("Cannot reach Suwayomi at {base}: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Suwayomi returned HTTP {}", resp.status().as_u16()));
        }
        let data: Value = resp
            .json()
            .await
            .map_err(|e| format!("Invalid GraphQL JSON: {e}"))?;
        let name = data
            .pointer("/data/aboutServer/name")
            .and_then(|v| v.as_str())
            .unwrap_or("Suwayomi");
        let version = data
            .pointer("/data/aboutServer/version")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown");
        let sources = data
            .pointer("/data/sources/nodes")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        Ok(json!({
            "name": name,
            "version": version,
            "sources": sources,
        }))
    }

    fn use_proma_for_manga(&self) -> bool {
        let s = self.load_suwayomi_settings();
        if s.mode == "external" && !s.url.trim().is_empty() {
            return false;
        }
        if (s.mode == "built-in" || s.mode == "engine")
            && find_suwayomi_jar(&self.suwayomi_dir()).is_some()
        {
            return false;
        }
        env_var_pair("PROMA_ENGINES_URL", "ANIME_ENGINE_URL").is_some()
            || find_proma_engines_bin(&self.anime_dir()).is_some()
            || find_anime_jars(&self.anime_dir()).is_some()
            || self.anime_dir().join("data").join("engine.db").is_file()
    }

    pub async fn list_suwayomi_extensions(&self, db_path: &Path) -> Vec<Value> {
        if self.use_proma_for_manga() || self.active_suwayomi_endpoint().is_none() {
            self.wake_if_installed(true);
            return self.list_proma_manga_extensions(db_path).await;
        }
        let built_in_mode = matches!(
            self.load_suwayomi_settings().mode.as_str(),
            "built-in" | "engine"
        );
        if built_in_mode {
            self.wake_if_installed(false);
        }
        let Some((base, user, pass)) = self.active_suwayomi_endpoint() else {
            return vec![];
        };
        let mut req = self.http.post(format!("{base}/api/graphql")).json(&json!({
            "query": "query { extensions { nodes { pkgName name lang versionName iconUrl isInstalled hasUpdate isObsolete isNsfw storeIndexUrl } } }"
        }));
        if let (Some(u), Some(p)) = (user, pass) {
            req = req.basic_auth(u, Some(p));
        }
        let Ok(resp) = req.send().await else {
            if built_in_mode {
                let cached = read_cached_suwayomi_extensions(&self.suwayomi_dir());
                if !cached.is_empty() {
                    return cached;
                }
                return self.list_proma_manga_extensions(db_path).await;
            }
            return vec![];
        };
        let Ok(data) = resp.json::<Value>().await else {
            if built_in_mode {
                let cached = read_cached_suwayomi_extensions(&self.suwayomi_dir());
                if !cached.is_empty() {
                    return cached;
                }
                return self.list_proma_manga_extensions(db_path).await;
            }
            return vec![];
        };
        let list: Vec<Value> = data
            .pointer("/data/extensions/nodes")
            .and_then(|v| v.as_array())
            .map(|nodes| {
                nodes
                    .iter()
                    .filter_map(|n| format_suwayomi_graphql_ext(n, &base))
                    .collect()
            })
            .unwrap_or_default();
        if !list.is_empty() && built_in_mode {
            write_standby_json(
                &self.suwayomi_dir().join("cached-extensions.json"),
                &Value::Array(list.clone()),
            );
        }
        if list.is_empty() && built_in_mode {
            let cached = read_cached_suwayomi_extensions(&self.suwayomi_dir());
            if !cached.is_empty() {
                return cached;
            }
            return self.list_proma_manga_extensions(db_path).await;
        }
        list
    }

    async fn list_proma_manga_extensions(&self, db_path: &Path) -> Vec<Value> {
        // 1. Fetch installed manga extensions from running ProMa-Engines (or SQLite engine.db when asleep).
        let mut installed: Vec<Value> = if let Some((base, token)) = self.anime_engine_connection().await {
            match self
                .http
                .get(format!("{base}/manga/extensions"))
                .bearer_auth(&token)
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => r.json::<Vec<Value>>().await.unwrap_or_default(),
                _ => vec![],
            }
        } else {
            vec![]
        };
        if installed.is_empty() {
            installed = read_disk_proma_extensions(&self.anime_dir(), "manga");
        }

        let installed_by_pkg: std::collections::HashMap<String, &Value> = installed
            .iter()
            .filter_map(|ext| {
                let pkg = ext.get("pkg").and_then(|v| v.as_str())?;
                Some((pkg.to_string(), ext))
            })
            .collect();
        let origins = load_extension_origins(&self.anime_dir());

        // 2. Load enabled manga extension repositories from SQLite and merge their indices.
        let db_p = db_path.to_path_buf();
        let repos: Vec<String> = tokio::task::spawn_blocking(move || {
            let Ok(conn) = db::open_db(&db_p) else {
                return vec![];
            };
            let Ok(mut stmt) = conn.prepare(
                "SELECT url FROM extension_repositories WHERE format = 'mihon' AND enabled = 1",
            ) else {
                return vec![];
            };
            stmt.query_map([], |r| r.get::<_, String>(0))
                .ok()
                .into_iter()
                .flatten()
                .filter_map(Result::ok)
                .collect()
        })
        .await
        .unwrap_or_default();

        let mut repo_fetch_failed = false;
        let mut offers_by_pkg: std::collections::HashMap<String, Vec<(String, Value)>> =
            std::collections::HashMap::new();
        let mut pkg_order: Vec<String> = Vec::new();
        for repo_url in &repos {
            let Ok(entries) = extensions::fetch_apk_index(&self.public_http, repo_url).await else {
                repo_fetch_failed = true;
                continue;
            };
            for entry in entries {
                let Some(pkg) = entry.get("pkg").and_then(|v| v.as_str()) else {
                    continue;
                };
                if !offers_by_pkg.contains_key(pkg) {
                    pkg_order.push(pkg.to_string());
                }
                offers_by_pkg
                    .entry(pkg.to_string())
                    .or_default()
                    .push((repo_url.clone(), entry));
            }
        }

        let mut seen = std::collections::HashSet::<String>::new();
        let mut out: Vec<Value> = Vec::new();
        for pkg in pkg_order {
            if !seen.insert(pkg.clone()) {
                continue;
            }
            let Some(offers) = offers_by_pkg.get(&pkg) else {
                continue;
            };
            let origin_key = format!("manga:{pkg}");
            let recorded_origin = origins.get(&origin_key).cloned();
            let chosen_idx = recorded_origin
                .as_deref()
                .and_then(|orig| offers.iter().position(|(u, _)| u == orig))
                .unwrap_or(0);
            let (repo_url, entry) = &offers[chosen_idx];
            let duplicate_repos: Vec<String> = offers
                .iter()
                .enumerate()
                .filter(|(i, _)| *i != chosen_idx)
                .map(|(_, (u, _))| u.clone())
                .collect();

            let raw_name = entry.get("name").and_then(|v| v.as_str()).unwrap_or(&pkg);
            let name = raw_name
                .strip_prefix("Tachiyomi:")
                .map(str::trim)
                .unwrap_or(raw_name);
            let available_version = entry
                .get("version")
                .and_then(|v| {
                    v.as_str()
                        .map(ToString::to_string)
                        .or_else(|| Some(v.to_string()))
                })
                .unwrap_or_default();
            let lang = entry
                .get("lang")
                .and_then(|v| v.as_str())
                .unwrap_or("all")
                .to_string();
            let is_nsfw = entry
                .get("nsfw")
                .map(|v| v.as_bool() == Some(true) || v.as_i64() == Some(1))
                .unwrap_or(false);
            let obsolete = entry_is_obsolete(entry);
            let incompatible = entry_is_incompatible(entry);
            let icon_url = extensions::resolve_apk_icon_url(repo_url, entry, &pkg);
            let installed_ext = installed_by_pkg.get(&pkg).copied();
            let inst_ver = installed_ext
                .and_then(|e| e.get("version").and_then(|v| v.as_str()))
                .map(ToString::to_string);
            let is_installed = installed_ext.is_some();
            let has_update = is_installed
                && extension_has_update(
                    inst_ver.as_deref().unwrap_or(""),
                    &available_version,
                    installed_ext.and_then(|e| e.get("code").and_then(|v| v.as_i64())),
                    entry.get("code").and_then(|v| v.as_i64()),
                );
            let sub_sources = extract_extension_sub_sources(entry, installed_ext, "suwayomi-");
            let status = resolve_extension_lifecycle_status(
                is_installed,
                has_update,
                false,
                obsolete,
                incompatible,
            );
            out.push(json!({
                "pkg_name": pkg,
                "name": name,
                "lang": lang,
                "version": inst_ver.clone().unwrap_or_else(|| available_version.clone()),
                "installed_version": inst_ver,
                "available_version": if available_version.is_empty() { Value::Null } else { json!(available_version) },
                "icon_url": icon_url,
                "is_nsfw": is_nsfw,
                "installed": is_installed,
                "has_update": has_update,
                "obsolete": obsolete,
                "orphaned": false,
                "repo_offline": false,
                "incompatible": incompatible,
                "unverified": true,
                "status": status,
                "source_count": sub_sources.len(),
                "sources": sub_sources,
                "repo": repo_url,
                "installed_repo": recorded_origin,
                "duplicate_repos": duplicate_repos,
            }));
        }

        // Include installed manga extensions missing from active repositories: mark as
        // `repo_offline` if any repository failed to refresh, otherwise `orphaned`.
        for ext in installed {
            let Some(pkg) = ext.get("pkg").and_then(|v| v.as_str()) else {
                continue;
            };
            if !seen.insert(pkg.to_string()) {
                continue;
            }
            let origin_key = format!("manga:{pkg}");
            let recorded_origin = origins.get(&origin_key).cloned();
            let orphaned = !repo_fetch_failed;
            let version = ext
                .get("version")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let sub_sources = extract_extension_sub_sources(&Value::Null, Some(&ext), "suwayomi-");
            let status = resolve_extension_lifecycle_status(true, false, orphaned, false, false);
            out.push(json!({
                "pkg_name": pkg,
                "name": ext.get("name").and_then(|v| v.as_str()).unwrap_or(pkg),
                "lang": ext.pointer("/sources/0/lang").and_then(|v| v.as_str()).unwrap_or("all"),
                "version": version,
                "installed_version": if version.is_empty() { Value::Null } else { json!(version) },
                "available_version": Value::Null,
                "icon_url": Value::Null,
                "is_nsfw": ext.get("nsfw").and_then(|v| v.as_bool()).unwrap_or(false),
                "installed": true,
                "has_update": false,
                "obsolete": false,
                "orphaned": orphaned,
                "repo_offline": repo_fetch_failed,
                "incompatible": false,
                "unverified": true,
                "status": status,
                "source_count": sub_sources.len(),
                "sources": sub_sources,
                "repo": Value::Null,
                "installed_repo": recorded_origin,
                "duplicate_repos": [],
            }));
        }

        out.sort_by(|a, b| {
            let na = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let nb = b.get("name").and_then(|v| v.as_str()).unwrap_or("");
            na.to_ascii_lowercase().cmp(&nb.to_ascii_lowercase())
        });
        out
    }

    pub async fn change_suwayomi_extension(
        &self,
        db_path: &Path,
        pkg_name: &str,
        action: &str,
    ) -> Result<Value, String> {
        if self.use_proma_for_manga() || self.active_suwayomi_endpoint().is_none() {
            return self
                .change_proma_manga_extension(db_path, pkg_name, action)
                .await;
        }
        let (base, user, pass) = self.ensure_suwayomi_endpoint().await?;
        let patch_field = match action {
            "install" => json!({ "install": true }),
            "update" => json!({ "update": true }),
            "uninstall" => json!({ "uninstall": true }),
            _ => return Err("Unsupported extension action".to_string()),
        };
        let send_update = || {
            let mut req = self.http.post(format!("{base}/api/graphql")).json(&json!({
                "query": "mutation ($input: UpdateExtensionInput!) { updateExtension(input: $input) { extension { pkgName name lang versionName iconUrl isInstalled hasUpdate isObsolete isNsfw storeIndexUrl } } }",
                "variables": { "input": { "id": pkg_name, "patch": patch_field } }
            }));
            if let (Some(ref u), Some(ref p)) = (&user, &pass) {
                req = req.basic_auth(u, Some(p));
            }
            req
        };
        let resp = send_update()
            .send()
            .await
            .map_err(|e| format!("Suwayomi request failed: {e}"))?;
        let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
        let mut ext = data
            .pointer("/data/updateExtension/extension")
            .and_then(|n| format_suwayomi_graphql_ext(n, &base))
            .unwrap_or(Value::Null);
        if ext.is_null() && matches!(action, "install" | "update") {
            // Freshly booted Suwayomi may not have synced/fetched its extension repositories yet.
            self.sync_mihon_repos(db_path).await;
            let mut fetch_req = self.http.post(format!("{base}/api/graphql")).json(&json!({
                "query": "mutation { fetchExtensions(input: {}) { extensions { pkgName } } }"
            }));
            if let (Some(ref u), Some(ref p)) = (&user, &pass) {
                fetch_req = fetch_req.basic_auth(u, Some(p));
            }
            let _ = fetch_req.send().await;
            if let Ok(retry_resp) = send_update().send().await {
                if let Ok(retry_data) = retry_resp.json::<Value>().await {
                    ext = retry_data
                        .pointer("/data/updateExtension/extension")
                        .and_then(|n| format_suwayomi_graphql_ext(n, &base))
                        .unwrap_or(Value::Null);
                }
            }
        }
        Ok(ext)
    }

    async fn post_proma_manga_extension(
        &self,
        base: &str,
        token: &str,
        apk_url: &str,
        pkg: &str,
    ) -> Result<Value, String> {
        let resp = self
            .http
            .post(format!("{base}/manga/extensions"))
            .bearer_auth(token)
            .timeout(Duration::from_secs(180))
            .json(&json!({ "apkUrl": apk_url, "pkg": pkg }))
            .send()
            .await
            .map_err(|e| format!("ProMa-Engines manga install failed: {e}"))?;
        let status = resp.status();
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        if !status.is_success() {
            let msg = body
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("ProMa-Engines rejected manga extension install");
            return Err(msg.to_string());
        }
        Ok(body)
    }

    async fn change_proma_manga_extension(
        &self,
        db_path: &Path,
        pkg_name: &str,
        action: &str,
    ) -> Result<Value, String> {
        if !is_safe_pkg_name(pkg_name) {
            return Err("Invalid extension package name".to_string());
        }
        let (base, token) = self.ensure_anime_engine_connection().await?;
        if action == "uninstall" {
            let resp = self
                .http
                .delete(format!("{base}/manga/extensions/{}", urlencoding_seg(pkg_name)))
                .bearer_auth(&token)
                .send()
                .await
                .map_err(|e| format!("Remove manga extension failed: {e}"))?;
            if !resp.status().is_success() {
                let code = resp.status().as_u16();
                let body: Value = resp.json().await.unwrap_or(Value::Null);
                let msg = body.get("error").and_then(|v| v.as_str()).unwrap_or("");
                if is_windows_file_lock_err(msg) || code == 500 {
                    let _ = self.stop_anime_engine().await;
                    remove_proma_ext_files(&self.anime_dir(), "manga", pkg_name);
                    let _ = self.start_anime_engine().await;
                } else {
                    return Err(if msg.is_empty() {
                        format!("ProMa-Engines answered HTTP {code}")
                    } else {
                        msg.to_string()
                    });
                }
            }
            remove_extension_origin(&self.anime_dir(), "manga", pkg_name);
            return Ok(json!({
                "pkg_name": pkg_name,
                "installed": false,
                "has_update": false,
                "obsolete": false,
                "orphaned": false,
                "status": "available",
            }));
        }

        if action != "install" && action != "update" {
            return Err("Unsupported extension action".to_string());
        }

        // Locate the APK entry across all enabled manga repositories, preferring the
        // originating repository when updating an existing installation.
        let db_p = db_path.to_path_buf();
        let mut repos: Vec<String> = tokio::task::spawn_blocking(move || {
            let Ok(conn) = db::open_db(&db_p) else {
                return vec![];
            };
            let Ok(mut stmt) = conn.prepare(
                "SELECT url FROM extension_repositories WHERE format = 'mihon' AND enabled = 1",
            ) else {
                return vec![];
            };
            stmt.query_map([], |r| r.get::<_, String>(0))
                .ok()
                .into_iter()
                .flatten()
                .filter_map(Result::ok)
                .collect()
        })
        .await
        .unwrap_or_default();
        if let Some(orig) = load_extension_origins(&self.anime_dir()).get(&format!("manga:{pkg_name}")) {
            if let Some(pos) = repos.iter().position(|u| u == orig) {
                let preferred = repos.remove(pos);
                repos.insert(0, preferred);
            }
        }

        let mut resolved: Option<(String, String, String, String, bool, Option<String>)> = None;
        for repo_url in repos {
            let Ok(entries) = extensions::fetch_apk_index(&self.public_http, &repo_url).await else {
                continue;
            };
            if let Some(entry) = entries
                .into_iter()
                .find(|e| e.get("pkg").and_then(|v| v.as_str()) == Some(pkg_name))
            {
                let apk_url = extensions::resolve_apk_download_url(&repo_url, &entry).await?;
                let icon_url = extensions::resolve_apk_icon_url(&repo_url, &entry, pkg_name);
                let raw_name = entry.get("name").and_then(|v| v.as_str()).unwrap_or(pkg_name);
                let name = raw_name.strip_prefix("Tachiyomi:").map(str::trim).unwrap_or(raw_name).to_string();
                let lang = entry.get("lang").and_then(|v| v.as_str()).unwrap_or("all").to_string();
                let is_nsfw = entry
                    .get("nsfw")
                    .map(|v| v.as_bool() == Some(true) || v.as_i64() == Some(1))
                    .unwrap_or(false);
                resolved = Some((apk_url, repo_url, name, lang, is_nsfw, icon_url));
                break;
            }
        }
        let (apk_url, repo_url, name, lang, is_nsfw, icon_url) =
            resolved.ok_or_else(|| format!("No enabled Mihon repository contains {pkg_name}"))?;

        let installed = match self
            .post_proma_manga_extension(&base, &token, &apk_url, pkg_name)
            .await
        {
            Ok(v) => v,
            Err(err) if is_windows_file_lock_err(&err) => {
                let _ = self.stop_anime_engine().await;
                remove_proma_ext_files(&self.anime_dir(), "manga", pkg_name);
                let (new_base, new_token) = self.ensure_anime_engine_connection().await?;
                self.post_proma_manga_extension(&new_base, &new_token, &apk_url, pkg_name)
                    .await?
            }
            Err(err) => return Err(err),
        };
        save_extension_origin(&self.anime_dir(), "manga", pkg_name, &repo_url);
        self.clear_filter_cache();

        let ver = installed
            .get("version")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        Ok(json!({
            "pkg_name": pkg_name,
            "name": installed.get("name").and_then(|v| v.as_str()).unwrap_or(&name),
            "lang": lang,
            "version": ver,
            "installed_version": if ver.is_empty() { Value::Null } else { json!(ver) },
            "available_version": if ver.is_empty() { Value::Null } else { json!(ver) },
            "icon_url": icon_url,
            "is_nsfw": installed.get("nsfw").and_then(|v| v.as_bool()).unwrap_or(is_nsfw),
            "installed": true,
            "has_update": false,
            "obsolete": false,
            "orphaned": false,
            "repo_offline": false,
            "incompatible": false,
            "unverified": true,
            "status": "installed",
            "repo": repo_url,
            "installed_repo": repo_url,
        }))
    }

    pub async fn import_suwayomi_library(
        &self,
        db_path: &Path,
        user_id: Option<&str>,
    ) -> Result<Value, String> {
        let (base, user, pass) = self.ensure_suwayomi_endpoint().await?;
        let query = r#"query {
            mangas(condition: { inLibrary: true }) {
                nodes {
                    id sourceId title thumbnailUrl author artist description genre status
                    chapters {
                        nodes {
                            id name url chapterNumber scanlator uploadDate pageCount isRead isBookmarked lastPageRead
                        }
                    }
                }
            }
        }"#;
        let mut req = self.http.post(format!("{base}/api/graphql")).json(&json!({ "query": query }));
        if let (Some(u), Some(p)) = (user, pass) {
            req = req.basic_auth(u, Some(p));
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("Suwayomi import failed: {e}"))?;
        let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
        let nodes = data
            .pointer("/data/mangas/nodes")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let count = nodes.len();
        let db_p = db_path.to_path_buf();
        let uid = user_id.map(ToString::to_string);
        let base_for_thumb = base.clone();
        let chapters_imported = tokio::task::spawn_blocking(move || -> rusqlite::Result<usize> {
            let conn = db::open_db(&db_p)?;
            let now = db::now_iso();
            let mut ch_count = 0usize;
            for m in nodes {
                let id = m.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
                let src_id = m.get("sourceId").and_then(|v| v.as_str()).unwrap_or("0");
                let raw_thumb = m.get("thumbnailUrl").and_then(|v| v.as_str()).unwrap_or("").trim();
                let thumb = if raw_thumb.starts_with('/') {
                    format!("{base_for_thumb}{raw_thumb}")
                } else {
                    raw_thumb.to_string()
                };
                let source_key = format!("suwayomi-{src_id}");
                let slug = format!("{id}");
                let payload = json!({
                    "slug": &slug,
                    "source": &source_key,
                    "title": m.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled"),
                    "author": m.get("author").and_then(|v| v.as_str()).unwrap_or("Unknown"),
                    "artist": m.get("artist").and_then(|v| v.as_str()).unwrap_or("Unknown"),
                    "description": m.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                    "thumbnail_url": thumb,
                    "status": m.get("status").and_then(|v| v.as_str()).unwrap_or("ONGOING"),
                    "genres": m.get("genre").cloned().unwrap_or(json!([])),
                    "in_library": true,
                    "kind": "manga",
                });
                let Ok((manga_row, _)) =
                    db::add_or_upsert_manga_for_user(&conn, &payload, uid.as_deref())
                else {
                    continue;
                };
                let Some(manga_id) = manga_row.get("id").and_then(|v| v.as_str()).map(ToString::to_string) else {
                    continue;
                };
                if let Some(chapters) = m.pointer("/chapters/nodes").and_then(|v| v.as_array()) {
                    for ch in chapters {
                        let ch_raw_id = ch
                            .get("id")
                            .and_then(|v| v.as_i64().map(|n| n.to_string()).or_else(|| v.as_str().map(ToString::to_string)))
                            .unwrap_or_default();
                        if ch_raw_id.is_empty() {
                            continue;
                        }
                        let release_date = ch
                            .get("uploadDate")
                            .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
                            .filter(|&ms| ms > 0)
                            .and_then(|ms| chrono::DateTime::from_timestamp_millis(ms))
                            .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
                        let ch_val = json!({
                            "source_chapter_key": ch_raw_id,
                            "url": ch.get("url").and_then(|v| v.as_str()).unwrap_or(""),
                            "name": ch.get("name").cloned().unwrap_or(Value::Null),
                            "scanlator": ch.get("scanlator").cloned().unwrap_or(Value::Null),
                            "chapter_number": ch.get("chapterNumber").and_then(|v| v.as_f64()).unwrap_or(-1.0),
                            "page_count": ch.get("pageCount").and_then(|v| v.as_i64()).filter(|&n| n > 0),
                            "release_date": release_date,
                        });
                        if let Ok(cid) = db::upsert_chapter_from_value(
                            &conn,
                            Some(&manga_id),
                            &source_key,
                            &slug,
                            &ch_val,
                        ) {
                            ch_count += 1;
                            let is_read = ch.get("isRead").and_then(|v| v.as_bool()).unwrap_or(false);
                            let is_bm = ch.get("isBookmarked").and_then(|v| v.as_bool()).unwrap_or(false);
                            let last_page = ch.get("lastPageRead").and_then(|v| v.as_i64()).unwrap_or(0).max(0);
                            if is_read || is_bm || last_page > 0 {
                                if let Some(ref u) = uid {
                                    let _ = conn.execute(
                                        "INSERT INTO user_chapter_state
                                         (id, user_id, chapter_id, is_read, is_bookmark, last_page_read, last_position_sec, updated_at, edited_at)
                                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?7)
                                         ON CONFLICT(user_id, chapter_id) DO UPDATE SET
                                           is_read = MAX(user_chapter_state.is_read, excluded.is_read),
                                           is_bookmark = MAX(user_chapter_state.is_bookmark, excluded.is_bookmark),
                                           last_page_read = MAX(user_chapter_state.last_page_read, excluded.last_page_read),
                                           updated_at = excluded.updated_at,
                                           edited_at = excluded.edited_at",
                                        rusqlite::params![db::new_id(), u, &cid, is_read, is_bm, last_page, &now],
                                    );
                                } else {
                                    let _ = conn.execute(
                                        "UPDATE chapters
                                         SET is_read = MAX(is_read, ?1),
                                             is_bookmark = MAX(is_bookmark, ?2),
                                             last_page_read = MAX(last_page_read, ?3),
                                             updated_at = ?4
                                         WHERE id = ?5",
                                        rusqlite::params![is_read, is_bm, last_page, &now, &cid],
                                    );
                                }
                            }
                        }
                    }
                }
            }
            Ok(ch_count)
        })
        .await
        .map_err(|e| format!("Task error: {e}"))?
        .map_err(|e| format!("DB error: {e}"))?;

        Ok(json!({ "id": db::new_id(), "titles": count, "chapters": chapters_imported }))
    }

    // ─── Unified Anime + Manga APK Engine (ProMa-Engines) ────────────────────

    pub async fn anime_engine_status(&self) -> Value {
        let dir = self.anime_dir();
        let rust_bin = find_proma_engines_bin(&dir);
        let jar_info = find_anime_jars(&dir);
        let installed = rust_bin.is_some() || jar_info.is_some();
        let cfg = self.load_anime_config();
        let external = env_var_pair("PROMA_ENGINES_URL", "ANIME_ENGINE_URL").is_some();
        let mut g = self.anime.lock().await;
        if let Some(ref mut child) = g.child {
            if matches!(child.try_wait(), Ok(Some(_))) {
                g.child = None;
                g.live_url = None;
                g.live_token = None;
                g.state = if installed { "stopped" } else { "not-installed" }.to_string();
            }
        } else if g.state == "not-installed" && installed {
            g.state = "stopped".to_string();
        }
        let disk_bytes = downloads::dir_size_bytes(&dir);
        let download = g.download_step.as_ref().map(|step| {
            json!({
                "step": step,
                "received": g.download_received,
                "total": g.download_total,
            })
        });
        let version = jar_info
            .as_ref()
            .map(|(_, _, ver, _)| ver.clone())
            .or_else(|| rust_bin.as_ref().map(|_| "0.4.2".to_string()));
        let runtime = if rust_bin.is_some() {
            Some("rust-proma-engines".to_string())
        } else {
            jar_info.as_ref().and_then(|(_, _, _, rt)| rt.clone())
        };
        let solver_status = self.solver.status_json().await;
        json!({
            "state": g.state,
            "supported": true,
            "external": external,
            "version": version,
            "runtime": runtime,
            "update": g.available_update,
            "download": download,
            "error": g.error,
            "lastLines": g.last_lines.iter().cloned().collect::<Vec<_>>(),
            "diskBytes": disk_bytes,
            "startWithServer": cfg.start_with_server,
            "autoUpdate": cfg.auto_update,
            "repository": ANIME_ENGINE_REPO,
            "cloudflareBypass": solver_status,
            "licenses": [
                {
                    "name": "ProMa-Engines",
                    "license": "MPL-2.0",
                    "url": format!("https://github.com/{ANIME_ENGINE_REPO}/blob/main/LICENSE"),
                },
                {
                    "name": "Suwayomi-Server",
                    "license": "MPL-2.0",
                    "url": "https://github.com/Suwayomi/Suwayomi-Server",
                },
                {
                    "name": "Aniyomi",
                    "license": "Apache-2.0",
                    "url": "https://github.com/aniyomiorg/aniyomi",
                },
                {
                    "name": "Mihon",
                    "license": "Apache-2.0",
                    "url": "https://github.com/mihonapp/mihon",
                },
                {
                    "name": "Eclipse Temurin",
                    "license": "GPL-2.0 with the Classpath Exception",
                    "url": "https://adoptium.net/about/",
                },
            ],
        })
    }

    pub async fn start_anime_engine(&self) -> Result<Value, String> {
        self.start_managed_engine(ManagedEngine::Anime).await?;
        Ok(self.anime_engine_status().await)
    }

    async fn run_anime_start(
        &self,
        startup: &Startup,
        gate: &Mutex<()>,
    ) -> Result<(String, Option<String>), String> {
        let process_guard = gate.lock().await;
        if !self.anime.lock().await.is_current_start(startup) {
            return Err("Anime engine startup was stopped.".to_string());
        }
        let dir = self.anime_dir();
        let rust_bin = find_proma_engines_bin(&dir);
        let jar_info = find_anime_jars(&dir);
        if rust_bin.is_none() && jar_info.is_none() {
            return Err("ProMa-Engines is not installed yet.".to_string());
        }

        let data_root = dir.join("data");
        let _ = std::fs::create_dir_all(&data_root);
        cleanup_stale_pid_file(&dir.join("anime-engine.pid"));
        let token = random_hex_token();
        let (configured_provider, configured_url, solver_timeout, configured_fallback) =
            self.solver.ensure_active_solver().await;
        let clearance_url = self.clearance.start().await.ok();
        let (solver_provider, solver_url, solver_fallback) = if let Some(ref bridge_url) = clearance_url {
            if configured_provider == "off" || configured_url.is_none() {
                ("flaresolverr".to_string(), Some(bridge_url.clone()), false)
            } else {
                (configured_provider, Some(bridge_url.clone()), configured_fallback)
            }
        } else {
            (configured_provider, configured_url, configured_fallback)
        };

        let build_jvm_cmd = |engine_jar: &Path, libs_jar: &Option<PathBuf>| -> Result<Command, String> {
            let java = self
                .resolve_java(&dir, &self.suwayomi_dir())
                .ok_or("Java 21 runtime not found. Reinstall ProMa-Engines to download Java 21.")?;
            let mut c = Command::new(&java);
            c.args([
                "-Xms32m",
                "-Xmx256m",
                "-Xss4m",
                "-XX:+UseZGC",
                "-XX:+ZGenerational",
                "-XX:+ZUncommit",
                "-XX:ZUncommitDelay=30",
                "-XX:MaxMetaspaceSize=128m",
            ]);
            if let Some(ref libs) = libs_jar {
                let sep = if cfg!(windows) { ";" } else { ":" };
                let cp = format!("{}{sep}{}", engine_jar.display(), libs.display());
                c.args(["-cp", &cp, "engine.MainKt"]);
            } else {
                c.arg("-jar").arg(engine_jar);
            }
            Ok(c)
        };

        let configure_cmd = |cmd: &mut Command| {
            cmd.current_dir(&dir)
                .env("PROMA_ENGINES_TOKEN", &token)
                .env("ANIME_ENGINE_TOKEN", &token)
                .env("PROMA_ENGINES_DATA", &data_root)
                .env("ANIME_ENGINE_DATA", &data_root)
                .env("PROMA_ENGINES_PORT", "0")
                .env("ANIME_ENGINE_PORT", "0")
                .env("PROMA_ENGINES_SOLVER_PROVIDER", &solver_provider)
                .env("PROMA_ENGINES_SOLVER_TIMEOUT_SECS", solver_timeout.to_string())
                .env(
                    "PROMA_ENGINES_SOLVER_AS_FALLBACK",
                    if solver_fallback { "true" } else { "false" },
                )
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            if let Some(ref url) = solver_url {
                cmd.env("PROMA_ENGINES_SOLVER_URL", url);
            } else {
                cmd.env_remove("PROMA_ENGINES_SOLVER_URL");
            }
            #[cfg(windows)]
            {
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
        };

        let mut candidates: Vec<Command> = Vec::new();
        if let Some(ref bin) = rust_bin {
            let mut c = Command::new(bin);
            if let Some(java) = self.resolve_java(&dir, &self.suwayomi_dir()) {
                c.env("PROMA_ENGINES_JAVA_BIN", &java)
                    .env("ANIME_ENGINE_JAVA_BIN", &java);
            }
            if let Some((ref engine_jar, Some(ref libs_jar), _, _)) = jar_info {
                c.env("PROMA_ENGINES_WORKER_JAR", engine_jar)
                    .env("ANIME_ENGINE_WORKER_JAR", engine_jar)
                    .env("PROMA_ENGINES_LIBS_JAR", libs_jar)
                    .env("ANIME_ENGINE_LIBS_JAR", libs_jar);
            }
            configure_cmd(&mut c);
            candidates.push(c);
        }
        if let Some((ref engine_jar, ref libs_jar, _, _)) = jar_info {
            match build_jvm_cmd(engine_jar, libs_jar) {
                Ok(mut c) => {
                    configure_cmd(&mut c);
                    candidates.push(c);
                }
                Err(err) if candidates.is_empty() => return Err(err),
                Err(_) => {}
            }
        }
        if candidates.is_empty() {
            return Err("ProMa-Engines is not installed yet.".to_string());
        }

        drop(process_guard);
        let mut last_err = String::new();
        let total_candidates = candidates.len();
        for (idx, mut cmd) in candidates.into_iter().enumerate() {
            let _attempt_guard = gate.lock().await;
            let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<u16>();
            let ready_tx = Arc::new(Mutex::new(Some(ready_tx)));
            {
                let mut g = self.anime.lock().await;
                if !g.is_current_start(startup) {
                    return Err("Anime engine startup was stopped.".to_string());
                }
                match cmd.spawn() {
                    Ok(mut child) => {
                        if let Some(pid) = child.id() {
                            let _ = std::fs::write(dir.join("anime-engine.pid"), pid.to_string());
                        }
                        if let Some(stdout) = child.stdout.take() {
                            drain_engine_lines(
                                stdout,
                                self.anime.clone(),
                                startup.clone(),
                                Some(ready_tx.clone()),
                            );
                        }
                        if let Some(stderr) = child.stderr.take() {
                            drain_engine_lines(
                                stderr,
                                self.anime.clone(),
                                startup.clone(),
                                Some(ready_tx.clone()),
                            );
                        }
                        g.child = Some(child);
                        g.live_token = Some(token.clone());
                    }
                    Err(e) => {
                        last_err = format!("Failed to start ProMa-Engines: {e}");
                        if idx + 1 < total_candidates {
                            continue;
                        }
                        return Err(last_err);
                    }
                }
            }
            drop(_attempt_guard);

            let outcome: Result<u16, String> = tokio::select! {
                result = tokio::time::timeout(Duration::from_secs(60), ready_rx) => {
                    match result {
                        Ok(Ok(port)) => Ok(port),
                        _ => {
                            let tail = self.anime.lock().await.last_lines.back().cloned().unwrap_or_default();
                            Err(if tail.is_empty() {
                                "The anime engine took too long to start".to_string()
                            } else {
                                format!("Anime engine failed to start: {tail}")
                            })
                        }
                    }
                }
                error = watch_starting_child(&self.anime, startup) => Err(error),
                result = wait_start(startup.subscribe()) => {
                    return result.and(Err("Anime engine startup was stopped.".to_string()));
                }
            };

            match outcome {
                Ok(port) => return Ok((format!("http://127.0.0.1:{port}"), Some(token))),
                Err(err) => {
                    let prev_child = self.anime.lock().await.child.take();
                    stop_engine_child(prev_child).await;
                    last_err = err;
                    if idx + 1 < total_candidates {
                        // Native binary failed (e.g., incompatible Linux glibc); retry with JVM host fallback.
                        continue;
                    }
                }
            }
        }
        Err(last_err)
    }

    pub async fn install_anime_engine(&self) -> Result<Value, String> {
        let dir = self.anime_dir();
        let sibling_dir = self.suwayomi_dir();
        let _ = std::fs::create_dir_all(&dir);
        let cancel = {
            let mut g = self.anime.lock().await;
            match g.reserve_install("engine")? {
                Some(flag) => flag,
                None => {
                    drop(g);
                    return Ok(self.anime_engine_status().await);
                }
            }
        };

        let http = self.public_http.clone();
        let dl_http = self.download_http.clone();
        let ani_ref = Arc::clone(&self.anime);
        let mgr = self.clone();

        tokio::spawn(async move {
            let res: Result<(), String> = async {
                let rel: Value = http
                    .get(ANIME_RELEASES_API)
                    .header("Accept", "application/vnd.github+json")
                    .send()
                    .await
                    .map_err(|e| format!("Fetch anime engine release: {e}"))?
                    .json()
                    .await
                    .map_err(|e| format!("Parse anime engine release: {e}"))?;
                let tag = sanitize_version_segment(
                    rel.get("tag_name")
                        .and_then(|v| v.as_str())
                        .ok_or("Missing release tag_name")?,
                )?;
                let assets = rel
                    .get("assets")
                    .and_then(|v| v.as_array())
                    .ok_or("Release has no assets")?;

                // Download native Rust ProMa-Engines host binary when published for this platform.
                if let Some(bin_asset_name) = platform_proma_asset_name() {
                    if let Some(bin_asset) = assets.iter().find(|a| {
                        a.get("name")
                            .and_then(|n| n.as_str())
                            .is_some_and(|n| n == bin_asset_name)
                    }) {
                        if let Some(bin_url) =
                            bin_asset.get("browser_download_url").and_then(|v| v.as_str())
                        {
                            let expected_sha =
                                resolve_github_asset_sha256(&http, assets, bin_asset).await;
                            let bin_dest = dir.join("bin").join(bin_asset_name);
                            stream_download_to_file(
                                &dl_http, bin_url, &bin_dest, "engine", &ani_ref, &cancel,
                            )
                            .await?;
                            if let Some(ref sha) = expected_sha {
                                verify_file_sha256(&bin_dest, sha, bin_asset_name)?;
                            }
                            #[cfg(unix)]
                            {
                                use std::os::unix::fs::PermissionsExt;
                                let _ = std::fs::set_permissions(
                                    &bin_dest,
                                    std::fs::Permissions::from_mode(0o755),
                                );
                            }
                        }
                    }
                }

                let engine_asset = find_proma_engine_jar_asset(assets)
                    .ok_or("No ProMa-Engines worker jar found in latest ProMa-Engines release")?;
                let engine_url = engine_asset
                    .get("browser_download_url")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing engine jar URL")?;
                let engine_sha = resolve_github_asset_sha256(&http, assets, engine_asset).await;

                let jar_dest = dir.join("engine").join(&tag).join("proma-engines.jar");
                stream_download_to_file(&dl_http, engine_url, &jar_dest, "engine", &ani_ref, &cancel)
                    .await?;
                if let Some(ref sha) = engine_sha {
                    verify_file_sha256(&jar_dest, sha, "proma-engines.jar")?;
                }

                let mut libs_sha: Option<String> = None;
                if let Some(libs_asset) = find_proma_libs_jar_asset(assets) {
                    if let Some(libs_url) =
                        libs_asset.get("browser_download_url").and_then(|v| v.as_str())
                    {
                        let expected_libs_sha =
                            resolve_github_asset_sha256(&http, assets, libs_asset).await;
                        let tmp_libs = dir.join("libs").join("proma-engines-libs.jar");
                        stream_download_to_file(
                            &dl_http, libs_url, &tmp_libs, "libs", &ani_ref, &cancel,
                        )
                        .await?;
                        if let Some(ref sha) = expected_libs_sha {
                            verify_file_sha256(&tmp_libs, sha, "proma-engines-libs.jar")?;
                        }
                        if let Some(sha) = file_sha256_hex(&tmp_libs) {
                            let short = &sha[..sha.len().min(16)];
                            let final_libs = dir
                                .join("libs")
                                .join(short)
                                .join("proma-engines-libs.jar");
                            if let Some(p) = final_libs.parent() {
                                let _ = tokio::fs::create_dir_all(p).await;
                            }
                            let _ = tokio::fs::rename(&tmp_libs, &final_libs).await;
                            libs_sha = Some(sha);
                        }
                    }
                }

                let runtime_ver =
                    ensure_bundled_jre(&http, &dl_http, &dir, &sibling_dir, &ani_ref, &cancel)
                        .await?;

                let rec = json!({
                    "version": tag,
                    "runtime": runtime_ver,
                    "libsSha256": libs_sha,
                    "startWithServer": true,
                    "autoUpdate": true,
                    "memoryMb": 256,
                });
                let _ = tokio::fs::write(
                    dir.join("anime-engine.json"),
                    serde_json::to_string_pretty(&rec).unwrap_or_default(),
                )
                .await;
                Ok(())
            }
            .await;

            let installed =
                find_proma_engines_bin(&dir).is_some() || find_anime_jars(&dir).is_some();
            let startup = ani_ref.lock().await.finish_install(res, installed);
            if let Some(startup) = startup {
                mgr.launch_managed_engine(ManagedEngine::Anime, startup);
            }
        });

        Ok(self.anime_engine_status().await)
    }

    pub async fn stop_anime_engine(&self) -> Value {
        self.stop_managed_engine(ManagedEngine::Anime, false).await;
        self.anime_engine_status().await
    }

    pub async fn cancel_anime_engine_download(&self) -> Value {
        let mut g = self.anime.lock().await;
        if let Some(ref flag) = g.cancel_download {
            flag.store(true, Ordering::Relaxed);
        }
        if g.state == "downloading" {
            g.download_step = None;
            g.state = if find_proma_engines_bin(&self.anime_dir()).is_some()
                || find_anime_jars(&self.anime_dir()).is_some()
            {
                "stopped"
            } else {
                "not-installed"
            }
            .to_string();
        }
        drop(g);
        self.anime_engine_status().await
    }

    pub async fn check_anime_engine_updates(&self) -> Value {
        let dir = self.anime_dir();
        let current_ver = read_json_file(&dir.join("anime-engine.json"))
            .and_then(|v| v.get("version").and_then(|x| x.as_str()).map(ToString::to_string))
            .or_else(|| find_anime_jars(&dir).map(|(_, _, ver, _)| ver));
        if let Ok(resp) = self
            .public_http
            .get(ANIME_RELEASES_API)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
        {
            if let Ok(rel) = resp.json::<Value>().await {
                if let Some(tag) = rel.get("tag_name").and_then(|v| v.as_str()) {
                    let norm_tag = tag.trim_start_matches('v');
                    let update = match current_ver.as_deref() {
                        Some(cur) if cur.trim_start_matches('v') != norm_tag => {
                            Some(json!({ "version": tag }))
                        }
                        _ => None,
                    };
                    self.anime.lock().await.available_update = update;
                }
            }
        }
        self.anime_engine_status().await
    }

    /// Hot-pushes the current FlareSolverr/Byparr configuration to a running ProMa-Engines host
    /// (which recycles its ephemeral micro-JVM worker so the change applies immediately).
    pub async fn sync_solver_to_running_proma(&self) {
        let (configured_provider, configured_url, timeout_secs, configured_fallback) =
            self.solver.ensure_active_solver().await;
        let Some((base, token)) = self.anime_engine_connection().await else {
            return;
        };
        let clearance_url = self.clearance.start().await.ok();
        let (provider, url, as_response_fallback) = if let Some(ref bridge_url) = clearance_url {
            if configured_provider == "off" || configured_url.is_none() {
                ("flaresolverr".to_string(), Some(bridge_url.clone()), false)
            } else {
                (configured_provider, Some(bridge_url.clone()), configured_fallback)
            }
        } else {
            (configured_provider, configured_url, configured_fallback)
        };
        let payload = if provider == "off" || url.is_none() {
            json!({
                "provider": "off",
                "timeoutSecs": timeout_secs,
                "asResponseFallback": as_response_fallback,
            })
        } else {
            json!({
                "provider": provider,
                "url": url,
                "timeoutSecs": timeout_secs,
                "asResponseFallback": as_response_fallback,
            })
        };
        let _ = self
            .http
            .put(format!("{base}/config/solver"))
            .bearer_auth(&token)
            .timeout(Duration::from_secs(10))
            .json(&payload)
            .send()
            .await;
    }

    pub async fn remove_anime_engine(&self, keep_data: bool) -> Value {
        let _ = self.stop_anime_engine().await;
        let dir = self.anime_dir();
        if keep_data {
            for part in ["bin", "engine", "libs", "runtime", "logs", "anime-engine.json"] {
                let p = dir.join(part);
                if p.is_dir() {
                    let _ = std::fs::remove_dir_all(&p);
                } else if p.is_file() {
                    let _ = std::fs::remove_file(&p);
                }
            }
        } else {
            let _ = std::fs::remove_dir_all(&dir);
        }
        let mut g = self.anime.lock().await;
        g.state = "not-installed".to_string();
        g.error = None;
        drop(g);
        self.solver.stop_managed_flaresolverr().await;
        self.anime_engine_status().await
    }

    pub async fn anime_engine_connection(&self) -> Option<(String, String)> {
        if let (Some(u), Some(t)) = (
            env_var_pair("PROMA_ENGINES_URL", "ANIME_ENGINE_URL"),
            env_var_pair("PROMA_ENGINES_TOKEN", "ANIME_ENGINE_TOKEN"),
        ) {
            return Some((u.trim_end_matches('/').to_string(), t));
        }
        let mut g = self.anime.lock().await;
        if g.state == "running" {
            g.last_used = Instant::now();
            if let (Some(u), Some(t)) = (g.live_url.clone(), g.live_token.clone()) {
                return Some((u, t));
            }
        }
        None
    }

    /// Returns an active ProMa-Engines connection, auto-starting the installed engine if stopped.
    pub async fn ensure_anime_engine_connection(&self) -> Result<(String, String), String> {
        if let Some(conn) = self.anime_engine_connection().await {
            return Ok(conn);
        }
        if find_proma_engines_bin(&self.anime_dir()).is_none()
            && find_anime_jars(&self.anime_dir()).is_none()
        {
            return Err("ProMa-Engines isn't installed yet. Install it in Settings → Extensions first.".to_string());
        }
        self.start_anime_engine().await?;
        self.anime_engine_connection()
            .await
            .ok_or_else(|| "ProMa-Engines started but isn't accepting connections yet.".to_string())
    }

    pub async fn list_anime_extensions(&self, db_path: &Path) -> Value {
        self.wake_if_installed(true);
        let conn_opt = self.anime_engine_connection().await;
        let engine_available = conn_opt.is_some()
            || find_proma_engines_bin(&self.anime_dir()).is_some()
            || find_anime_jars(&self.anime_dir()).is_some();

        // Fetch installed packages from the running Anime Engine (falling back to on-disk metadata
        // in `data/extensions/*.json` when the engine is stopped/standby).
        let mut installed: Vec<Value> = if let Some((ref base, ref token)) = conn_opt {
            match self
                .http
                .get(format!("{base}/extensions"))
                .bearer_auth(token)
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => {
                    let val: Value = r.json().await.unwrap_or_else(|_| json!([]));
                    val.as_array()
                        .cloned()
                        .or_else(|| val.get("extensions").and_then(|v| v.as_array()).cloned())
                        .unwrap_or_default()
                }
                _ => vec![],
            }
        } else {
            vec![]
        };
        if installed.is_empty() {
            installed = read_disk_anime_extensions(&self.anime_dir());
        }

        let installed_by_pkg: std::collections::HashMap<String, &Value> = installed
            .iter()
            .filter_map(|ext| {
                let pkg = ext.get("pkg").and_then(|v| v.as_str())?;
                Some((pkg.to_string(), ext))
            })
            .collect();
        let origins = load_extension_origins(&self.anime_dir());

        // Load all enabled anime extension repositories from SQLite and merge their indices.
        let db_p = db_path.to_path_buf();
        let repos: Vec<(String, String, String)> = tokio::task::spawn_blocking(move || {
            let Ok(conn) = db::open_db(&db_p) else {
                return vec![];
            };
            let Ok(mut stmt) = conn.prepare(
                "SELECT id, COALESCE(name, url), url FROM extension_repositories WHERE format = 'aniyomi' AND enabled = 1",
            ) else {
                return vec![];
            };
            stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .ok()
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
            .collect()
        })
        .await
        .unwrap_or_default();

        let mut repo_fetch_failed = false;
        let mut offers_by_pkg: std::collections::HashMap<String, Vec<(String, String, String, Value)>> =
            std::collections::HashMap::new();
        let mut pkg_order: Vec<String> = Vec::new();
        for (repo_id, repo_name, repo_url) in &repos {
            let Ok(entries) = extensions::fetch_apk_index(&self.public_http, repo_url).await else {
                repo_fetch_failed = true;
                continue;
            };
            for entry in entries {
                let Some(pkg) = entry.get("pkg").and_then(|v| v.as_str()) else {
                    continue;
                };
                if !offers_by_pkg.contains_key(pkg) {
                    pkg_order.push(pkg.to_string());
                }
                offers_by_pkg.entry(pkg.to_string()).or_default().push((
                    repo_id.clone(),
                    repo_name.clone(),
                    repo_url.clone(),
                    entry,
                ));
            }
        }

        let mut seen = std::collections::HashSet::<String>::new();
        let mut available: Vec<Value> = Vec::new();
        for pkg in pkg_order {
            if !seen.insert(pkg.clone()) {
                continue;
            }
            let Some(offers) = offers_by_pkg.get(&pkg) else {
                continue;
            };
            let origin_key = format!("anime:{pkg}");
            let recorded_origin = origins.get(&origin_key).cloned();
            let chosen_idx = recorded_origin
                .as_deref()
                .and_then(|orig| offers.iter().position(|(_, _, u, _)| u == orig))
                .unwrap_or(0);
            let (repo_id, repo_name, repo_url, entry) = &offers[chosen_idx];
            let duplicate_repos: Vec<String> = offers
                .iter()
                .enumerate()
                .filter(|(i, _)| *i != chosen_idx)
                .map(|(_, (_, _, u, _))| u.clone())
                .collect();

            let raw_name = entry.get("name").and_then(|v| v.as_str()).unwrap_or(&pkg);
            let name = raw_name
                .strip_prefix("Aniyomi:")
                .map(str::trim)
                .unwrap_or(raw_name);
            let version = entry
                .get("version")
                .and_then(|v| {
                    v.as_str()
                        .map(ToString::to_string)
                        .or_else(|| Some(v.to_string()))
                })
                .unwrap_or_default();
            let lang = entry
                .get("lang")
                .and_then(|v| v.as_str())
                .unwrap_or("en")
                .to_string();
            let nsfw = entry
                .get("nsfw")
                .map(|v| v.as_bool() == Some(true) || v.as_i64() == Some(1))
                .unwrap_or(false);
            let obsolete = entry_is_obsolete(entry);
            let incompatible = entry_is_incompatible(entry);
            let icon_url = extensions::resolve_apk_icon_url(repo_url, entry, &pkg)
                .unwrap_or_default();
            let installed_ext = installed_by_pkg.get(&pkg).copied();
            let inst_ver = installed_ext
                .and_then(|e| e.get("version").and_then(|v| v.as_str()))
                .map(ToString::to_string);
            let is_installed = installed_ext.is_some();
            let has_update = is_installed
                && extension_has_update(
                    inst_ver.as_deref().unwrap_or(""),
                    &version,
                    installed_ext.and_then(|e| e.get("code").and_then(|v| v.as_i64())),
                    entry.get("code").and_then(|v| v.as_i64()),
                );
            let sub_sources = extract_extension_sub_sources(entry, installed_ext, "aniyomi-");
            let status = resolve_extension_lifecycle_status(
                is_installed,
                has_update,
                false,
                obsolete,
                incompatible,
            );
            let display_repo_name =
                extensions::normalize_repository_display_name(Some(repo_name.as_str()), repo_url);
            available.push(json!({
                "repository_id": repo_id,
                "repository_name": display_repo_name,
                "repository_url": repo_url,
                "icon_url": icon_url,
                "pkg": pkg,
                "name": name,
                "version": version,
                "available_version": if version.is_empty() { Value::Null } else { json!(version) },
                "lang": lang,
                "nsfw": nsfw,
                "installed_version": inst_ver,
                "has_update": has_update,
                "obsolete": obsolete,
                "orphaned": false,
                "repo_offline": false,
                "incompatible": incompatible,
                "unverified": true,
                "status": status,
                "source_count": sub_sources.len(),
                "sources": sub_sources,
                "installed_repo": recorded_origin,
                "duplicate_repos": duplicate_repos,
            }));
        }

        // Retain installed anime extensions that are no longer listed in any active repository
        // so orphaned packages stay visible for migration and removal.
        for ext in &installed {
            let Some(pkg) = ext.get("pkg").and_then(|v| v.as_str()) else {
                continue;
            };
            if !seen.insert(pkg.to_string()) {
                continue;
            }
            let origin_key = format!("anime:{pkg}");
            let recorded_origin = origins.get(&origin_key).cloned();
            let orphaned = !repo_fetch_failed;
            let version = ext
                .get("version")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let sub_sources = extract_extension_sub_sources(&Value::Null, Some(ext), "aniyomi-");
            let status = resolve_extension_lifecycle_status(true, false, orphaned, false, false);
            available.push(json!({
                "repository_id": "",
                "repository_name": recorded_origin.as_deref().map(extensions::repository_name_from_url).unwrap_or_default(),
                "repository_url": recorded_origin,
                "icon_url": "",
                "pkg": pkg,
                "name": ext.get("name").and_then(|v| v.as_str()).unwrap_or(pkg),
                "version": version,
                "available_version": Value::Null,
                "lang": ext.pointer("/sources/0/lang").and_then(|v| v.as_str()).unwrap_or("all"),
                "nsfw": ext.get("nsfw").and_then(|v| v.as_bool()).unwrap_or(false),
                "installed_version": if version.is_empty() { json!("0") } else { json!(version) },
                "has_update": false,
                "obsolete": false,
                "orphaned": orphaned,
                "repo_offline": repo_fetch_failed,
                "incompatible": false,
                "unverified": true,
                "status": status,
                "source_count": sub_sources.len(),
                "sources": sub_sources,
                "installed_repo": recorded_origin,
                "duplicate_repos": [],
            }));
        }

        json!({
            "engine": engine_available,
            "available": available,
            "installed": installed,
        })
    }

    async fn post_anime_extension(
        &self,
        base: &str,
        token: &str,
        apk_url: &str,
        pkg: &str,
    ) -> Result<Value, String> {
        let resp = self
            .http
            .post(format!("{base}/extensions"))
            .bearer_auth(token)
            .timeout(Duration::from_secs(180))
            .json(&json!({ "apkUrl": apk_url, "pkg": pkg }))
            .send()
            .await
            .map_err(|e| format!("Anime engine install failed: {e}"))?;
        let status = resp.status();
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        if !status.is_success() {
            let msg = body
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("Anime engine rejected extension install");
            return Err(msg.to_string());
        }
        Ok(body)
    }

    pub async fn install_anime_extension(
        &self,
        db_path: &Path,
        repository_id: &str,
        pkg: &str,
    ) -> Result<Value, String> {
        if !is_safe_pkg_name(pkg) {
            return Err("Invalid extension package name".to_string());
        }
        let (base, token) = self.ensure_anime_engine_connection().await?;
        let db_p = db_path.to_path_buf();
        let rid = repository_id.to_string();
        let repo_url: String = tokio::task::spawn_blocking(move || -> Option<String> {
            let conn = db::open_db(&db_p).ok()?;
            conn.query_row(
                "SELECT url FROM extension_repositories WHERE id = ?1 AND format = 'aniyomi'",
                rusqlite::params![&rid],
                |r| r.get(0),
            )
            .ok()
        })
        .await
        .ok()
        .flatten()
        .ok_or("Aniyomi repository not found")?;

        let entries = extensions::fetch_apk_index(&self.public_http, &repo_url).await?;
        let entry = entries
            .into_iter()
            .find(|e| e.get("pkg").and_then(|v| v.as_str()) == Some(pkg))
            .ok_or_else(|| format!("The repository has no package {pkg}"))?;
        let apk_url = extensions::resolve_apk_download_url(&repo_url, &entry).await?;

        let res = match self.post_anime_extension(&base, &token, &apk_url, pkg).await {
            Ok(v) => Ok(v),
            Err(err) if is_windows_file_lock_err(&err) => {
                // Windows locks loaded extension JARs inside the JVM; stop engine, clear the old JAR,
                // restart cleanly, and retry the install once.
                let _ = self.stop_anime_engine().await;
                remove_anime_ext_files(&self.anime_dir(), pkg);
                let (new_base, new_token) = self.ensure_anime_engine_connection().await?;
                self.post_anime_extension(&new_base, &new_token, &apk_url, pkg)
                    .await
            }
            Err(err) => Err(err),
        };
        if res.is_ok() {
            save_extension_origin(&self.anime_dir(), "anime", pkg, &repo_url);
            self.clear_filter_cache();
        }
        res
    }

    pub async fn remove_anime_extension(&self, pkg: &str) -> Result<(), String> {
        if !is_safe_pkg_name(pkg) {
            return Err("Invalid extension package name".to_string());
        }
        let (base, token) = self.ensure_anime_engine_connection().await?;
        let resp = self
            .http
            .delete(format!("{base}/extensions/{}", urlencoding_seg(pkg)))
            .bearer_auth(&token)
            .send()
            .await
            .map_err(|e| format!("Remove anime extension failed: {e}"))?;
        if resp.status().is_success() {
            remove_extension_origin(&self.anime_dir(), "anime", pkg);
            self.clear_filter_cache();
            return Ok(());
        }
        let status_code = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        let msg = body
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if is_windows_file_lock_err(&msg) || status_code == 500 {
            let _ = self.stop_anime_engine().await;
            remove_anime_ext_files(&self.anime_dir(), pkg);
            remove_extension_origin(&self.anime_dir(), "anime", pkg);
            let _ = self.start_anime_engine().await;
            return Ok(());
        }
        Err(if msg.is_empty() {
            format!("Anime engine answered HTTP {status_code}")
        } else {
            msg
        })
    }

    pub async fn sync_mihon_repos(&self, db_path: &Path) {
        let Some((base, user, pass)) = self.active_suwayomi_endpoint() else {
            return;
        };
        let db_p = db_path.to_path_buf();
        let wanted: Vec<String> = tokio::task::spawn_blocking(move || {
            let Ok(conn) = db::open_db(&db_p) else {
                return vec![];
            };
            let Ok(mut stmt) = conn.prepare(
                "SELECT url FROM extension_repositories WHERE format = 'mihon' AND enabled = 1",
            ) else {
                return vec![];
            };
            stmt.query_map([], |r| r.get::<_, String>(0))
                .ok()
                .into_iter()
                .flatten()
                .filter_map(Result::ok)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .await
        .unwrap_or_default();

        let post_gql = |query: &str, variables: Value| {
            let mut req = self
                .http
                .post(format!("{base}/api/graphql"))
                .json(&json!({ "query": query, "variables": variables }));
            if let (Some(ref u), Some(ref p)) = (&user, &pass) {
                req = req.basic_auth(u, Some(p));
            }
            req
        };

        // Suwayomi 2.4 uses `extensionStores` + `addExtensionStore` / `removeExtensionStore` + `fetchExtensions`.
        let list_resp = post_gql("query { extensionStores { nodes { indexUrl name } } }", json!({}))
            .send()
            .await
            .ok();
        let current_stores: Option<Vec<String>> = match list_resp {
            Some(r) if r.status().is_success() => r.json::<Value>().await.ok().and_then(|v| {
                v.pointer("/data/extensionStores/nodes")
                    .and_then(|n| n.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|item| item.get("indexUrl").and_then(|u| u.as_str()).map(ToString::to_string))
                            .collect()
                    })
            }),
            _ => None,
        };

        if let Some(current) = current_stores {
            let mut changed = false;
            for existing in &current {
                if !wanted.contains(existing) {
                    let _ = post_gql(
                        "mutation RemoveRepository($url: String!) { removeExtensionStore(input: { indexUrl: $url }) { extensionStore { indexUrl } } }",
                        json!({ "url": existing }),
                    )
                    .send()
                    .await;
                    changed = true;
                }
            }
            for url in &wanted {
                if !current.contains(url) {
                    let _ = post_gql(
                        "mutation AddRepository($url: String!) { addExtensionStore(input: { indexUrl: $url }) { extensionStore { indexUrl } } }",
                        json!({ "url": url }),
                    )
                    .send()
                    .await;
                    changed = true;
                }
            }
            if changed {
                let _ = post_gql(
                    "mutation { fetchExtensions(input: {}) { extensions { pkgName } } }",
                    json!({}),
                )
                .send()
                .await;
            }
            return;
        }

        // Legacy Suwayomi fallback (<2.4)
        let _ = post_gql(
            "mutation ($repos: [String!]!) { setSettings(input: { settings: { extensionRepos: $repos } }) { settings { extensionRepos } } }",
            json!({ "repos": wanted }),
        )
        .send()
        .await;
    }

    // ─── Live Anime Engine (`aniyomi-*`) Sources ─────────────────────────────

    pub async fn list_anime_sources(&self) -> Vec<Value> {
        let mut live_answered = false;
        let mut exts: Vec<Value> = if let Some((base, token)) = self.anime_engine_connection().await {
            match self
                .http
                .get(format!("{base}/extensions"))
                .bearer_auth(&token)
                .send()
                .await
            {
                Ok(resp) if resp.status().is_success() => {
                    if let Ok(live) = resp.json::<Vec<Value>>().await {
                        live_answered = true;
                        write_standby_json(
                            &self.anime_dir().join("cached-extensions.json"),
                            &Value::Array(live.clone()),
                        );
                        live
                    } else {
                        vec![]
                    }
                }
                _ => vec![],
            }
        } else {
            vec![]
        };
        if !live_answered {
            exts = read_disk_proma_extensions(&self.anime_dir(), "anime");
            if exts.is_empty() {
                exts = read_cached_anime_extensions(&self.anime_dir());
            }
        }
        let mut out = Vec::new();
        for ext in exts {
            let ext_nsfw = ext.get("nsfw").and_then(|v| v.as_bool()).unwrap_or(false);
            let ext_pkg = ext.get("pkg").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(srcs) = ext.get("sources").and_then(|v| v.as_array()) {
                for s in srcs {
                    let Some(raw_id) = s
                        .get("id")
                        .and_then(|v| {
                            v.as_str()
                                .map(ToString::to_string)
                                .or_else(|| v.as_i64().map(|n| n.to_string()))
                        })
                    else {
                        continue;
                    };
                    out.push(json!({
                        "id": format!("aniyomi-{raw_id}"),
                        "name": s.get("name").and_then(|v| v.as_str()).unwrap_or(&raw_id),
                        "lang": s.get("lang").and_then(|v| v.as_str()).unwrap_or("en"),
                        "base_url": s.get("baseUrl").and_then(|v| v.as_str()).unwrap_or(""),
                        "isNSFW": s.get("nsfw").and_then(|v| v.as_bool()).unwrap_or(ext_nsfw),
                        "provider": "anime-engine",
                        "kind": "anime",
                        "pkg": ext_pkg,
                        "supportsLatest": s.get("supportsLatest").and_then(|v| v.as_bool()).unwrap_or(true),
                    }));
                }
            }
        }
        out
    }

    async fn fetch_anime_raw_filters(&self, raw_id: &str) -> Result<Vec<engine_filters::RawFilter>, String> {
        let cache_key = format!("anime:{raw_id}");
        if let Some(cached) = self.cached_raw_filters(&cache_key) {
            return Ok(cached);
        }
        let (base, token) = self.ensure_anime_engine_connection().await?;
        let url = format!("{base}/sources/{}/filters", urlencoding_seg(raw_id));
        let resp = self
            .http
            .get(&url)
            .bearer_auth(&token)
            .timeout(self.solver.request_timeout(30))
            .send()
            .await
            .map_err(|e| format!("Anime engine filters request failed: {e}"))?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            self.store_raw_filters(cache_key, Vec::new());
            return Ok(Vec::new());
        }
        if !resp.status().is_success() {
            return Err(format!(
                "Anime engine filters answered HTTP {}",
                resp.status().as_u16()
            ));
        }
        let raw_json: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
        let parsed = engine_filters::parse_raw_filters(&raw_json);
        self.store_raw_filters(cache_key, parsed.clone());
        Ok(parsed)
    }

    pub async fn anime_source_filters(&self, raw_id: &str) -> Result<Value, String> {
        let raw = self.fetch_anime_raw_filters(raw_id).await?;
        Ok(Value::Array(engine_filters::to_manga_filters(&raw)))
    }

    pub async fn anime_source_page(
        &self,
        raw_id: &str,
        mode: &str, // "popular" | "latest" | "search"
        query: Option<&str>,
        cursor: Option<&str>,
        filters: Option<&Value>,
    ) -> Result<Value, String> {
        let (base, token) = self.ensure_anime_engine_connection().await?;
        let page: u32 = cursor.and_then(|c| c.parse().ok()).filter(|&n| n >= 1).unwrap_or(1);

        let changes = if engine_filters::has_active_filters(filters) {
            let raw = self.fetch_anime_raw_filters(raw_id).await?;
            engine_filters::to_filter_changes(&raw, filters.unwrap_or(&Value::Null))
        } else {
            Vec::new()
        };

        let resp = if !changes.is_empty() {
            let url = format!(
                "{base}/sources/{}/search?page={page}",
                urlencoding_seg(raw_id)
            );
            self.http
                .post(&url)
                .bearer_auth(&token)
                .timeout(self.solver.request_timeout(60))
                .json(&json!({
                    "query": query.unwrap_or("").trim(),
                    "filters": changes,
                }))
                .send()
                .await
                .map_err(|e| format!("Anime engine filtered search failed: {e}"))?
        } else {
            let url = match mode {
                "search" => format!(
                    "{base}/sources/{}/search?q={}&page={page}",
                    urlencoding_seg(raw_id),
                    urlencoding_seg(query.unwrap_or(""))
                ),
                "latest" => format!("{base}/sources/{}/latest?page={page}", urlencoding_seg(raw_id)),
                _ => format!("{base}/sources/{}/popular?page={page}", urlencoding_seg(raw_id)),
            };
            self.http
                .get(&url)
                .bearer_auth(&token)
                .timeout(self.solver.request_timeout(60))
                .send()
                .await
                .map_err(|e| format!("Anime engine request failed: {e}"))?
        };
        if !resp.status().is_success() {
            return Err(format!("Anime engine answered HTTP {}", resp.status().as_u16()));
        }
        let dto: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
        let full_src_id = format!("aniyomi-{raw_id}");
        let items: Vec<Value> = dto
            .get("animes")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .take(200)
                    .filter_map(|a| {
                        let raw_url = a.get("url").and_then(|v| v.as_str())?;
                        let key = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw_url.as_bytes());
                        Some(json!({
                            "id": key,
                            "slug": key,
                            "title": a.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled"),
                            "source": &full_src_id,
                            "thumbnail_url": a.get("thumbnailUrl").and_then(|v| v.as_str()).unwrap_or(""),
                        }))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let has_next = dto.get("hasNextPage").and_then(|v| v.as_bool()).unwrap_or(false) && !items.is_empty();
        let mut out = json!({ "items": items, "hasMore": has_next });
        if has_next {
            out.as_object_mut()
                .unwrap()
                .insert("nextCursor".to_string(), json!((page + 1).to_string()));
        }
        Ok(out)
    }

    pub async fn anime_source_details(&self, raw_id: &str, slug_key: &str) -> Result<Value, String> {
        let (base, token) = self.ensure_anime_engine_connection().await?;
        let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(slug_key.as_bytes())
            .ok()
            .and_then(|b| String::from_utf8(b).ok())
            .unwrap_or_else(|| slug_key.to_string());
        let src_seg = urlencoding_seg(raw_id);
        let det_resp = self
            .http
            .post(format!("{base}/sources/{src_seg}/details"))
            .bearer_auth(&token)
            .timeout(self.solver.request_timeout(60))
            .json(&json!({ "url": decoded }))
            .send()
            .await
            .map_err(|e| format!("Anime details failed: {e}"))?;
        let anime: Value = det_resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;

        let ep_resp = self
            .http
            .post(format!("{base}/sources/{src_seg}/episodes"))
            .bearer_auth(&token)
            .timeout(self.solver.request_timeout(60))
            .json(&json!({ "url": decoded }))
            .send()
            .await
            .map_err(|e| format!("Anime episodes failed: {e}"))?;
        let ep_list: Vec<Value> = ep_resp.json().await.unwrap_or_default();
        let ep_len = ep_list.len();
        let chapters: Vec<Value> = ep_list
            .into_iter()
            .enumerate()
            .filter_map(|(i, ep)| {
                let u = ep.get("url").and_then(|v| v.as_str())?;
                let ek = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(u.as_bytes());
                let num = ep
                    .get("episodeNumber")
                    .and_then(|v| v.as_f64())
                    .filter(|&n| n > 0.0)
                    .unwrap_or((ep_len - i) as f64);
                let ms = ep.get("dateUpload").and_then(|v| v.as_i64()).unwrap_or(0);
                let release_date = if ms > 0 {
                    chrono::DateTime::from_timestamp_millis(ms)
                        .map(|d| d.to_rfc3339())
                        .unwrap_or_default()
                } else {
                    String::new()
                };
                Some(json!({
                    "id": ek,
                    "name": ep.get("name").and_then(|v| v.as_str()).unwrap_or("Episode"),
                    "url": u,
                    "chapter_number": num,
                    "scanlator": ep.get("scanlator"),
                    "last_page_read": 0,
                    "release_date": release_date,
                    "pages": [],
                }))
            })
            .collect();

        let status = match anime.get("status").and_then(|v| v.as_i64()).unwrap_or(0) {
            1 => "ONGOING",
            2 | 4 => "COMPLETED",
            5 => "CANCELLED",
            6 => "HIATUS",
            _ => "UNKNOWN",
        };
        let split_csv = |s: Option<&str>| -> Vec<String> {
            s.unwrap_or("")
                .split(',')
                .map(str::trim)
                .filter(|x| !x.is_empty())
                .map(ToString::to_string)
                .collect()
        };
        Ok(json!({
            "id": slug_key,
            "slug": slug_key,
            "title": anime.get("title").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or("Untitled"),
            "source": format!("aniyomi-{raw_id}"),
            "thumbnail_url": anime.get("thumbnailUrl").and_then(|v| v.as_str()).unwrap_or(""),
            "url": decoded,
            "author": split_csv(anime.get("author").and_then(|v| v.as_str())),
            "artist": split_csv(anime.get("artist").and_then(|v| v.as_str())),
            "description": anime.get("description").and_then(|v| v.as_str()).unwrap_or(""),
            "genres": split_csv(anime.get("genre").and_then(|v| v.as_str())),
            "status": status,
            "chapters": chapters,
        }))
    }

    pub async fn anime_source_videos(
        &self,
        raw_id: &str,
        episode_key: &str,
        first_only: bool,
    ) -> Result<Value, String> {
        let (base, token) = self.ensure_anime_engine_connection().await?;
        let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(episode_key.as_bytes())
            .ok()
            .and_then(|b| String::from_utf8(b).ok())
            .unwrap_or_else(|| episode_key.to_string());
        let qs = if first_only { "?first=1" } else { "" };
        let resp = self
            .http
            .post(format!("{base}/sources/{}/videos{qs}", urlencoding_seg(raw_id)))
            .bearer_auth(&token)
            .timeout(self.solver.request_timeout(120))
            .json(&json!({ "url": decoded }))
            .send()
            .await
            .map_err(|e| format!("Anime videos failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Anime engine answered HTTP {}", resp.status().as_u16()));
        }
        let videos: Vec<Value> = resp.json().await.unwrap_or_default();
        let mut streams = Vec::new();
        let mut subtitles = Vec::new();
        let mut seen_streams = std::collections::HashSet::<String>::new();
        let mut seen_subs = std::collections::HashSet::<String>::new();
        for v in videos {
            let Some(url) = v.get("url").and_then(|x| x.as_str()).map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            let headers = v.get("headers").cloned().unwrap_or_else(|| json!({}));
            if let Some(subs) = v.get("subtitles").and_then(|x| x.as_array()) {
                for s in subs {
                    if let Some(su) = s.get("url").and_then(|x| x.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                        if !seen_subs.insert(su.to_string()) {
                            continue;
                        }
                        let fmt = if su.to_ascii_lowercase().contains(".srt") {
                            "srt"
                        } else {
                            "vtt"
                        };
                        subtitles.push(json!({
                            "url": su,
                            "lang": s.get("lang").and_then(|x| x.as_str()).unwrap_or("Unknown"),
                            "format": fmt,
                            "headers": headers,
                        }));
                    }
                }
            }
            let quality = v.get("quality").and_then(|x| x.as_str()).unwrap_or("Default");
            if !seen_streams.insert(format!("{url}\0{quality}")) {
                continue;
            }
            let mut audio_tracks: Vec<Value> = v
                .get("audioTracks")
                .or_else(|| v.get("audios"))
                .and_then(|x| x.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|track| {
                            let tu = track.get("url").and_then(|x| x.as_str()).map(str::trim).filter(|s| !s.is_empty())?;
                            Some(json!({
                                "url": tu,
                                "lang": track.get("lang").and_then(|x| x.as_str()).unwrap_or("Audio"),
                                "headers": headers,
                            }))
                        })
                        .take(20)
                        .collect()
                })
                .unwrap_or_default();
            let lower_url = url.to_ascii_lowercase();
            let is_hls = !audio_tracks.is_empty()
                || lower_url.contains(".m3u8")
                || lower_url.contains("m3u8")
                || v.get("type")
                    .and_then(|x| x.as_str())
                    .is_some_and(|t| t.eq_ignore_ascii_case("hls"));
            if is_hls && audio_tracks.is_empty() {
                let hdr_map: std::collections::HashMap<String, String> = headers
                    .as_object()
                    .map(|m| {
                        m.iter()
                            .filter_map(|(k, val)| val.as_str().map(|s| (k.clone(), s.to_string())))
                            .collect()
                    })
                    .unwrap_or_default();
                let recovered = crate::media_proxy::recover_demuxed_hls_audio(&self.http, url, &hdr_map).await;
                for (au, lang) in recovered.into_iter().take(20) {
                    audio_tracks.push(json!({
                        "url": au,
                        "lang": lang,
                        "headers": headers,
                    }));
                }
            }
            let mut stream_obj = json!({
                "url": url,
                "type": if is_hls { "hls" } else { "mp4" },
                "quality": quality,
                "headers": headers,
            });
            if !audio_tracks.is_empty() {
                stream_obj
                    .as_object_mut()
                    .unwrap()
                    .insert("audioTracks".to_string(), Value::Array(audio_tracks));
            }
            streams.push(stream_obj);
        }
        Ok(json!({ "streams": streams, "subtitles": subtitles }))
    }

    // ─── Live Manga APK (`suwayomi-*`) Sources (ProMa-Engines Unified or External Suwayomi) ──

    /// Returns `(base_url, bearer_token)` when ProMa-Engines handles built-in manga APKs,
    /// auto-starting ProMa-Engines on demand if installed and currently in standby.
    async fn proma_manga_connection(&self) -> Option<(String, String)> {
        if !self.use_proma_for_manga() {
            return None;
        }
        self.ensure_anime_engine_connection().await.ok()
    }

    pub async fn list_suwayomi_sources(&self) -> Vec<Value> {
        // Fast path: unified ProMa-Engines Rust host (reads live or SQLite engine.db at 0 MB Java!).
        if self.use_proma_for_manga() {
            if let Some((base, token)) = self.anime_engine_connection().await {
                if let Ok(resp) = self
                    .http
                    .get(format!("{base}/manga/sources"))
                    .bearer_auth(&token)
                    .send()
                    .await
                {
                    if resp.status().is_success() {
                        let arr: Vec<Value> = resp.json().await.unwrap_or_default();
                        return arr
                            .into_iter()
                            .filter_map(|s| {
                                let raw_id = s.get("id").and_then(|v| v.as_str())?;
                                Some(json!({
                                    "id": format!("suwayomi-{raw_id}"),
                                    "name": s.get("name").and_then(|v| v.as_str()).unwrap_or(raw_id),
                                    "lang": s.get("lang").and_then(|v| v.as_str()).unwrap_or("en"),
                                    "base_url": s.get("baseUrl").and_then(|v| v.as_str()).unwrap_or(""),
                                    "isNSFW": s.get("nsfw").and_then(|v| v.as_bool()).unwrap_or(false),
                                    "provider": "suwayomi",
                                    "kind": "manga",
                                    "pkg": s.get("pkg").and_then(|v| v.as_str()).unwrap_or(""),
                                    "supportsLatest": s.get("supportsLatest").and_then(|v| v.as_bool()).unwrap_or(true),
                                }))
                            })
                            .collect();
                    }
                }
            }
            // Standby / stopped fallback: read installed manga sources straight from SQLite engine.db!
            let disk_exts = read_disk_proma_extensions(&self.anime_dir(), "manga");
            let mut out = Vec::new();
            for ext in disk_exts {
                let ext_nsfw = ext.get("nsfw").and_then(|v| v.as_bool()).unwrap_or(false);
                let ext_pkg = ext.get("pkg").and_then(|v| v.as_str()).unwrap_or("");
                if let Some(srcs) = ext.get("sources").and_then(|v| v.as_array()) {
                    for s in srcs {
                        let Some(raw_id) = s.get("id").and_then(|v| v.as_str()) else {
                            continue;
                        };
                        out.push(json!({
                            "id": format!("suwayomi-{raw_id}"),
                            "name": s.get("name").and_then(|v| v.as_str()).unwrap_or(raw_id),
                            "lang": s.get("lang").and_then(|v| v.as_str()).unwrap_or("en"),
                            "base_url": s.get("baseUrl").and_then(|v| v.as_str()).unwrap_or(""),
                            "isNSFW": s.get("nsfw").and_then(|v| v.as_bool()).unwrap_or(ext_nsfw),
                            "provider": "suwayomi",
                            "kind": "manga",
                            "pkg": ext_pkg,
                            "supportsLatest": s.get("supportsLatest").and_then(|v| v.as_bool()).unwrap_or(true),
                        }));
                    }
                }
            }
            return out;
        }

        let settings = self.load_suwayomi_settings();
        if settings.mode == "off" {
            return vec![];
        }
        let built_in_mode = matches!(settings.mode.as_str(), "built-in" | "engine");
        let Some((base, user, pass)) = self.active_suwayomi_endpoint() else {
            return if built_in_mode {
                read_cached_suwayomi_sources(&self.suwayomi_dir())
            } else {
                vec![]
            };
        };
        let mut req = self.http.post(format!("{base}/api/graphql")).json(&json!({
            "query": "query { sources { nodes { id name lang iconUrl isNsfw supportsLatest baseUrl } } }"
        }));
        if let (Some(u), Some(p)) = (user, pass) {
            req = req.basic_auth(u, Some(p));
        }
        let Ok(resp) = req.send().await else {
            return if built_in_mode {
                read_cached_suwayomi_sources(&self.suwayomi_dir())
            } else {
                vec![]
            };
        };
        let Ok(data) = resp.json::<Value>().await else {
            return if built_in_mode {
                read_cached_suwayomi_sources(&self.suwayomi_dir())
            } else {
                vec![]
            };
        };
        let Some(raw_nodes) = data
            .pointer("/data/sources/nodes")
            .and_then(|v| v.as_array())
            .cloned()
        else {
            return if built_in_mode {
                read_cached_suwayomi_sources(&self.suwayomi_dir())
            } else {
                vec![]
            };
        };
        if built_in_mode {
            // Persist Node-compatible standby cache so Discover sources never vanish when Suwayomi sleeps on idle.
            let cache_entries: Vec<Value> = raw_nodes
                .iter()
                .filter(|s| s.get("id").and_then(|v| v.as_str()).is_some_and(|id| id != "0"))
                .cloned()
                .collect();
            write_standby_json(
                &self.suwayomi_dir().join("cached-sources.json"),
                &Value::Array(cache_entries),
            );
        }
        raw_nodes
            .iter()
            .filter_map(|s| {
                let raw_id = s.get("id").and_then(|v| v.as_str())?;
                if raw_id == "0" {
                    return None; // skip Suwayomi internal local source
                }
                let icon_url = s
                    .get("iconUrl")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|u| !u.is_empty())
                    .map(|raw| {
                        if raw.starts_with('/') {
                            format!("{base}{raw}")
                        } else {
                            extensions::normalize_repo_url(raw)
                        }
                    });
                Some(json!({
                    "id": format!("suwayomi-{raw_id}"),
                    "name": s.get("name").and_then(|v| v.as_str()).unwrap_or(raw_id),
                    "lang": s.get("lang").and_then(|v| v.as_str()).unwrap_or("en"),
                    "base_url": s.get("baseUrl").and_then(|v| v.as_str()).unwrap_or(""),
                    "icon_url": icon_url,
                    "isNSFW": s.get("isNsfw").and_then(|v| v.as_bool()).unwrap_or(false),
                    "provider": "suwayomi",
                    "kind": "manga",
                    "supportsLatest": s.get("supportsLatest").and_then(|v| v.as_bool()).unwrap_or(true),
                }))
            })
            .collect()
    }

    async fn fetch_proma_manga_raw_filters(
        &self,
        base: &str,
        token: &str,
        raw_id: &str,
    ) -> Result<Vec<engine_filters::RawFilter>, String> {
        let cache_key = format!("proma-manga:{raw_id}");
        if let Some(cached) = self.cached_raw_filters(&cache_key) {
            return Ok(cached);
        }
        let url = format!("{base}/manga/sources/{}/filters", urlencoding_seg(raw_id));
        let resp = self
            .http
            .get(&url)
            .bearer_auth(token)
            .timeout(self.solver.request_timeout(30))
            .send()
            .await
            .map_err(|e| format!("ProMa-Engines manga filters request failed: {e}"))?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            self.store_raw_filters(cache_key, Vec::new());
            return Ok(Vec::new());
        }
        if !resp.status().is_success() {
            return Err(format!(
                "ProMa-Engines manga filters answered HTTP {}",
                resp.status().as_u16()
            ));
        }
        let raw_json: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
        let parsed = engine_filters::parse_raw_filters(&raw_json);
        self.store_raw_filters(cache_key, parsed.clone());
        Ok(parsed)
    }

    async fn fetch_suwayomi_graphql_raw_filters(
        &self,
        base: &str,
        user: Option<&str>,
        pass: Option<&str>,
        raw_id: &str,
    ) -> Result<Vec<engine_filters::RawFilter>, String> {
        let cache_key = format!("suwayomi:{raw_id}");
        if let Some(cached) = self.cached_raw_filters(&cache_key) {
            return Ok(cached);
        }
        let mut req = self
            .http
            .post(format!("{base}/api/graphql"))
            .timeout(Duration::from_secs(30))
            .json(&json!({
                "query": engine_filters::SUWAYOMI_FILTERS_QUERY,
                "variables": { "id": raw_id },
            }));
        if let (Some(u), Some(p)) = (user, pass) {
            req = req.basic_auth(u, Some(p));
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("Suwayomi filters request failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!(
                "Suwayomi filters answered HTTP {}",
                resp.status().as_u16()
            ));
        }
        let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
        if let Some(err) = extract_suwayomi_graphql_error(&data) {
            return Err(err);
        }
        if data.pointer("/data/source").is_none_or(|v| v.is_null()) {
            return Err("Suwayomi no longer has this source".to_string());
        }
        let raw_val = data
            .pointer("/data/source/filters")
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new()));
        let parsed = engine_filters::parse_raw_filters(&raw_val);
        self.store_raw_filters(cache_key, parsed.clone());
        Ok(parsed)
    }

    pub async fn suwayomi_source_filters(&self, raw_id: &str) -> Result<Value, String> {
        if let Some((base, token)) = self.proma_manga_connection().await {
            let raw = self.fetch_proma_manga_raw_filters(&base, &token, raw_id).await?;
            return Ok(Value::Array(engine_filters::to_manga_filters(&raw)));
        }
        let (base, user, pass) = self.ensure_suwayomi_endpoint().await?;
        let raw = self
            .fetch_suwayomi_graphql_raw_filters(&base, user.as_deref(), pass.as_deref(), raw_id)
            .await?;
        Ok(Value::Array(engine_filters::to_manga_filters(&raw)))
    }

    pub async fn suwayomi_source_browse(
        &self,
        raw_id: &str,
        mode: &str, // "POPULAR" | "LATEST" | "SEARCH"
        query: Option<&str>,
        cursor: Option<&str>,
        filters: Option<&Value>,
    ) -> Result<Value, String> {
        let page: u32 = cursor.and_then(|c| c.parse().ok()).filter(|&n| n >= 1).unwrap_or(1);
        let has_filters = engine_filters::has_active_filters(filters);

        // Unified ProMa-Engines Rust host path (replaces Suwayomi-Server JVM!).
        if let Some((base, token)) = self.proma_manga_connection().await {
            let changes = if has_filters {
                let raw = self.fetch_proma_manga_raw_filters(&base, &token, raw_id).await?;
                engine_filters::to_filter_changes(&raw, filters.unwrap_or(&Value::Null))
            } else {
                Vec::new()
            };

            let resp = if !changes.is_empty() {
                let url = format!(
                    "{base}/manga/sources/{}/search?page={page}",
                    urlencoding_seg(raw_id)
                );
                self.http
                    .post(&url)
                    .bearer_auth(&token)
                    .timeout(self.solver.request_timeout(60))
                    .json(&json!({
                        "query": query.unwrap_or("").trim(),
                        "filters": changes,
                    }))
                    .send()
                    .await
                    .map_err(|e| format!("ProMa-Engines manga filtered search failed: {e}"))?
            } else {
                let url = match mode {
                    "SEARCH" => format!(
                        "{base}/manga/sources/{}/search?q={}&page={page}",
                        urlencoding_seg(raw_id),
                        urlencoding_seg(query.unwrap_or(""))
                    ),
                    "LATEST" => format!(
                        "{base}/manga/sources/{}/latest?page={page}",
                        urlencoding_seg(raw_id)
                    ),
                    _ => format!(
                        "{base}/manga/sources/{}/popular?page={page}",
                        urlencoding_seg(raw_id)
                    ),
                };
                self.http
                    .get(&url)
                    .bearer_auth(&token)
                    .timeout(self.solver.request_timeout(60))
                    .send()
                    .await
                    .map_err(|e| format!("ProMa-Engines manga browse failed: {e}"))?
            };
            if !resp.status().is_success() {
                return Err(format!("ProMa-Engines answered HTTP {}", resp.status().as_u16()));
            }
            let dto: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let full_id = format!("suwayomi-{raw_id}");
            let items: Vec<Value> = dto
                .get("mangas")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .take(200)
                        .filter_map(|m| {
                            let raw_url = m.get("url").and_then(|v| v.as_str())?;
                            let key = base64::engine::general_purpose::URL_SAFE_NO_PAD
                                .encode(raw_url.as_bytes());
                            Some(json!({
                                "id": key,
                                "slug": key,
                                "title": m.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled"),
                                "source": &full_id,
                                "thumbnail_url": m.get("thumbnailUrl").and_then(|v| v.as_str()).unwrap_or(""),
                            }))
                        })
                        .collect()
                })
                .unwrap_or_default();
            let has_next = dto.get("hasNextPage").and_then(|v| v.as_bool()).unwrap_or(false)
                && !items.is_empty();
            let mut out = json!({ "items": items, "hasMore": has_next });
            if has_next {
                out.as_object_mut()
                    .unwrap()
                    .insert("nextCursor".to_string(), json!((page + 1).to_string()));
            }
            return Ok(out);
        }

        let (base, user, pass) = self.ensure_suwayomi_endpoint().await?;
        let changes = if has_filters {
            let raw = self
                .fetch_suwayomi_graphql_raw_filters(&base, user.as_deref(), pass.as_deref(), raw_id)
                .await?;
            engine_filters::to_filter_changes(&raw, filters.unwrap_or(&Value::Null))
        } else {
            Vec::new()
        };
        // Suwayomi's sources apply filters to SEARCH only, so a filtered browse is a blank search.
        let effective_mode = if !changes.is_empty() || mode == "SEARCH" {
            "SEARCH"
        } else {
            mode
        };
        let mut input = json!({
            "source": raw_id,
            "type": effective_mode,
            "page": page,
        });
        if effective_mode == "SEARCH" {
            input.as_object_mut().unwrap().insert("query".to_string(), json!(query.unwrap_or("")));
        }
        if !changes.is_empty() {
            input.as_object_mut().unwrap().insert("filters".to_string(), json!(changes));
        }
        let mut req = self.http.post(format!("{base}/api/graphql")).timeout(Duration::from_secs(60)).json(&json!({
            "query": "mutation ($input: FetchSourceMangaInput!) { fetchSourceManga(input: $input) { hasNextPage mangas { id title thumbnailUrl } } }",
            "variables": { "input": input }
        }));
        if let (Some(u), Some(p)) = (user, pass) {
            req = req.basic_auth(u, Some(p));
        }
        let resp = req.send().await.map_err(|e| format!("Suwayomi browse failed: {e}"))?;
        let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
        if let Some(err) = extract_suwayomi_graphql_error(&data) {
            return Err(err);
        }
        let full_id = format!("suwayomi-{raw_id}");
        let items: Vec<Value> = data
            .pointer("/data/fetchSourceManga/mangas")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| {
                        let mid = m.get("id").and_then(|v| v.as_i64())?;
                        let thumb = m.get("thumbnailUrl").and_then(|v| v.as_str()).unwrap_or("");
                        let abs_thumb = if thumb.starts_with('/') {
                            format!("{base}{thumb}")
                        } else {
                            thumb.to_string()
                        };
                        Some(json!({
                            "id": mid.to_string(),
                            "slug": mid.to_string(),
                            "title": m.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled"),
                            "source": &full_id,
                            "thumbnail_url": abs_thumb,
                        }))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let has_next = data
            .pointer("/data/fetchSourceManga/hasNextPage")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            && !items.is_empty();
        let mut out = json!({ "items": items, "hasMore": has_next });
        if has_next {
            out.as_object_mut()
                .unwrap()
                .insert("nextCursor".to_string(), json!((page + 1).to_string()));
        }
        Ok(out)
    }

    pub async fn suwayomi_source_details(&self, raw_id: &str, manga_id: &str) -> Result<Value, String> {
        // Unified ProMa-Engines Rust host path when manga_id is a base64url URL key.
        if let Some((base, token)) = self.proma_manga_connection().await {
            let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(manga_id.as_bytes())
                .ok()
                .and_then(|b| String::from_utf8(b).ok())
                .unwrap_or_else(|| manga_id.to_string());
            let src_seg = urlencoding_seg(raw_id);
            let det_resp = self
                .http
                .post(format!("{base}/manga/sources/{src_seg}/details"))
                .bearer_auth(&token)
                .timeout(self.solver.request_timeout(60))
                .json(&json!({ "url": decoded }))
                .send()
                .await
                .map_err(|e| format!("ProMa-Engines manga details failed: {e}"))?;
            let m: Value = det_resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let ch_resp = self
                .http
                .post(format!("{base}/manga/sources/{src_seg}/chapters"))
                .bearer_auth(&token)
                .timeout(self.solver.request_timeout(60))
                .json(&json!({ "url": decoded }))
                .send()
                .await
                .map_err(|e| format!("ProMa-Engines manga chapters failed: {e}"))?;
            let ch_list: Vec<Value> = ch_resp.json().await.unwrap_or_default();
            let chapters: Vec<Value> = ch_list
                .into_iter()
                .filter_map(|c| {
                    let u = c.get("url").and_then(|v| v.as_str())?;
                    let ck = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(u.as_bytes());
                    Some(json!({
                        "id": ck,
                        "name": c.get("name").and_then(|v| v.as_str()).unwrap_or("Chapter"),
                        "url": u,
                        "chapter_number": c.get("chapterNumber").and_then(|v| v.as_f64()).unwrap_or(0.0),
                        "scanlator": c.get("scanlator"),
                        "last_page_read": 0,
                        "release_date": "",
                        "pages": [],
                    }))
                })
                .collect();
            let genres: Vec<String> = m
                .get("genre")
                .and_then(|v| v.as_str())
                .map(|g| g.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect())
                .unwrap_or_default();
            return Ok(json!({
                "id": manga_id,
                "slug": manga_id,
                "title": m.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled"),
                "source": format!("suwayomi-{raw_id}"),
                "thumbnail_url": m.get("thumbnailUrl").and_then(|v| v.as_str()).unwrap_or(""),
                "url": m.get("url").and_then(|v| v.as_str()).unwrap_or(&decoded),
                "author": m.get("author").and_then(|v| v.as_str()).map(|s| vec![s]).unwrap_or_default(),
                "artist": m.get("artist").and_then(|v| v.as_str()).map(|s| vec![s]).unwrap_or_default(),
                "description": m.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                "genres": genres,
                "status": "UNKNOWN",
                "chapters": chapters,
            }));
        }

        let (base, user, pass) = self.ensure_suwayomi_endpoint().await?;
        let mid: i64 = manga_id.parse().map_err(|_| "Invalid Suwayomi manga id")?;

        let mut req1 = self.http.post(format!("{base}/api/graphql")).timeout(Duration::from_secs(60)).json(&json!({
            "query": "mutation ($input: FetchMangaInput!) { fetchManga(input: $input) { manga { id title thumbnailUrl url realUrl author artist description genre status } } }",
            "variables": { "input": { "id": mid } }
        }));
        if let (Some(ref u), Some(ref p)) = (&user, &pass) {
            req1 = req1.basic_auth(u, Some(p));
        }
        let d1: Value = req1.send().await.map_err(|e| format!("Suwayomi fetchManga failed: {e}"))?.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
        if let Some(err) = extract_suwayomi_graphql_error(&d1) {
            return Err(err);
        }
        let m = d1.pointer("/data/fetchManga/manga").ok_or("Suwayomi manga not found")?;

        let mut req2 = self.http.post(format!("{base}/api/graphql")).timeout(Duration::from_secs(60)).json(&json!({
            "query": "mutation ($input: FetchChaptersInput!) { fetchChapters(input: $input) { chapters { id name url realUrl chapterNumber scanlator uploadDate } } }",
            "variables": { "input": { "mangaId": mid } }
        }));
        if let (Some(ref u), Some(ref p)) = (&user, &pass) {
            req2 = req2.basic_auth(u, Some(p));
        }
        let d2: Value = req2.send().await.map_err(|e| format!("Suwayomi fetchChapters failed: {e}"))?.json().await.unwrap_or(Value::Null);
        if let Some(err) = extract_suwayomi_graphql_error(&d2) {
            return Err(err);
        }
        let chapters: Vec<Value> = d2
            .pointer("/data/fetchChapters/chapters")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|c| {
                        let cid = c.get("id").and_then(|v| v.as_i64())?;
                        Some(json!({
                            "id": cid.to_string(),
                            "name": c.get("name").and_then(|v| v.as_str()).unwrap_or("Chapter"),
                            "url": c.get("realUrl").or_else(|| c.get("url")).and_then(|v| v.as_str()).unwrap_or(""),
                            "chapter_number": c.get("chapterNumber").and_then(|v| v.as_f64()).unwrap_or(0.0),
                            "scanlator": c.get("scanlator"),
                            "last_page_read": 0,
                            "release_date": "",
                            "pages": [],
                        }))
                    })
                    .collect()
            })
            .unwrap_or_default();

        let thumb = m.get("thumbnailUrl").and_then(|v| v.as_str()).unwrap_or("");
        let abs_thumb = if thumb.starts_with('/') {
            format!("{base}{thumb}")
        } else {
            thumb.to_string()
        };
        Ok(json!({
            "id": manga_id,
            "slug": manga_id,
            "title": m.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled"),
            "source": format!("suwayomi-{raw_id}"),
            "thumbnail_url": abs_thumb,
            "url": m.get("realUrl").or_else(|| m.get("url")).and_then(|v| v.as_str()).unwrap_or(""),
            "author": m.get("author").and_then(|v| v.as_str()).map(|s| vec![s]).unwrap_or_default(),
            "artist": m.get("artist").and_then(|v| v.as_str()).map(|s| vec![s]).unwrap_or_default(),
            "description": m.get("description").and_then(|v| v.as_str()).unwrap_or(""),
            "genres": m.get("genre").cloned().unwrap_or_else(|| json!([])),
            "status": m.get("status").and_then(|v| v.as_str()).unwrap_or("UNKNOWN"),
            "chapters": chapters,
        }))
    }

    pub async fn suwayomi_source_pages(&self, raw_id: &str, chapter_id: &str) -> Result<Value, String> {
        if let Some((base, token)) = self.proma_manga_connection().await {
            let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(chapter_id.as_bytes())
                .ok()
                .and_then(|b| String::from_utf8(b).ok())
                .unwrap_or_else(|| chapter_id.to_string());
            let resp = self
                .http
                .post(format!("{base}/manga/sources/{}/pages", urlencoding_seg(raw_id)))
                .bearer_auth(&token)
                .timeout(self.solver.request_timeout(60))
                .json(&json!({ "url": decoded }))
                .send()
                .await
                .map_err(|e| format!("ProMa-Engines pages failed: {e}"))?;
            let pages: Vec<Value> = resp.json().await.unwrap_or_default();
            let items: Vec<Value> = pages
                .into_iter()
                .enumerate()
                .filter_map(|(idx, p)| {
                    let img = p.get("imageUrl").and_then(|v| v.as_str())?;
                    Some(json!({ "index": idx, "image_url": img }))
                })
                .collect();
            let total = items.len();
            return Ok(json!({ "items": items, "total": total }));
        }

        let (base, user, pass) = self.ensure_suwayomi_endpoint().await?;
        let cid: i64 = chapter_id.parse().map_err(|_| "Invalid Suwayomi chapter id")?;
        let mut req = self.http.post(format!("{base}/api/graphql")).timeout(Duration::from_secs(60)).json(&json!({
            "query": "mutation ($input: FetchChapterPagesInput!) { fetchChapterPages(input: $input) { pages } }",
            "variables": { "input": { "chapterId": cid } }
        }));
        if let (Some(u), Some(p)) = (user, pass) {
            req = req.basic_auth(u, Some(p));
        }
        let data: Value = req.send().await.map_err(|e| format!("Suwayomi pages failed: {e}"))?.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
        if let Some(err) = extract_suwayomi_graphql_error(&data) {
            return Err(err);
        }
        let items: Vec<Value> = data
            .pointer("/data/fetchChapterPages/pages")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .enumerate()
                    .filter_map(|(idx, p)| {
                        let raw = p.as_str()?;
                        let abs = if raw.starts_with('/') {
                            format!("{base}{raw}")
                        } else {
                            raw.to_string()
                        };
                        Some(json!({ "index": idx, "image_url": abs }))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let total = items.len();
        Ok(json!({ "items": items, "total": total }))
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

fn is_safe_pkg_name(pkg: &str) -> bool {
    !pkg.is_empty()
        && pkg.len() <= 200
        && !pkg.contains("..")
        && pkg
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn is_windows_file_lock_err(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("used by another process")
        || lower.contains("filesystemexception")
        || lower.contains("accessdeniedexception")
        || lower.contains("being used")
}

fn format_suwayomi_graphql_ext(node: &Value, base: &str) -> Option<Value> {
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

fn entry_is_obsolete(entry: &Value) -> bool {
    entry.get("obsolete").and_then(|v| v.as_bool()).unwrap_or(false)
        || entry.get("isObsolete").and_then(|v| v.as_bool()).unwrap_or(false)
        || entry.get("deprecated").and_then(|v| v.as_bool()).unwrap_or(false)
}

fn entry_is_incompatible(entry: &Value) -> bool {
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

fn extract_extension_sub_sources(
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

fn extension_origins_path(anime_dir: &Path) -> PathBuf {
    anime_dir.join("data").join("installed-extension-origins.json")
}

fn load_extension_origins(anime_dir: &Path) -> std::collections::HashMap<String, String> {
    std::fs::read_to_string(extension_origins_path(anime_dir))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_extension_origin(anime_dir: &Path, kind: &str, pkg: &str, repo_url: &str) {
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

fn remove_extension_origin(anime_dir: &Path, kind: &str, pkg: &str) {
    let path = extension_origins_path(anime_dir);
    let mut map = load_extension_origins(anime_dir);
    if map.remove(&format!("{kind}:{pkg}")).is_some() {
        if let Ok(raw) = serde_json::to_string_pretty(&map) {
            let _ = std::fs::write(path, raw);
        }
    }
}

fn remove_anime_ext_files(anime_dir: &Path, pkg: &str) {
    remove_proma_ext_files(anime_dir, "anime", pkg);
}

fn remove_proma_ext_files(anime_dir: &Path, kind: &str, pkg: &str) {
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

fn read_disk_anime_extensions(anime_dir: &Path) -> Vec<Value> {
    read_disk_proma_extensions(anime_dir, "anime")
}

fn read_legacy_disk_anime_extensions(anime_dir: &Path) -> Vec<Value> {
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

fn pid_matches_engine(pid: u32) -> bool {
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

fn suwayomi_peer_pid_alive(dir: &Path) -> bool {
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

fn pid_matches_suwayomi(pid: u32) -> bool {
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

fn cleanup_stale_pid_file(pid_path: &Path) {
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

#[cfg(test)]
mod suwayomi_endpoint_tests {
    use super::*;

    #[tokio::test]
    async fn active_suwayomi_endpoint_reads_server_conf_port_and_requires_installed_jar() {
        let root = std::env::temp_dir().join(format!("pm-suw-port-{}", crate::db::new_id()));
        let suw_dir = root.join("suwayomi-engine");
        let data_dir = suw_dir.join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::write(
            root.join("suwayomi.json"),
            r#"{"mode":"built-in","enabled":true,"url":"http://127.0.0.1:4567"}"#,
        )
        .unwrap();
        std::fs::write(
            data_dir.join("server.conf"),
            "server.ip = \"127.0.0.1\"\nserver.port = 49608 # default: 4567\nserver.authMode = \"BASIC_AUTH\"\nserver.authUsername = \"u\"\nserver.authPassword = \"p\"\n# >>> Projekt Manga managed settings\nserver.port = 61287\n",
        )
        .unwrap();

        assert_eq!(read_suwayomi_conf_port(&suw_dir), Some(61287));

        let mgr = EngineManager::new(root.clone(), reqwest::Client::new());
        // Built-in mode uses the final overridden port from server.conf (not the earlier template line or 4567).
        let ep = mgr.active_suwayomi_endpoint().expect("endpoint from server.conf");
        assert_eq!(ep.0, "http://127.0.0.1:61287");
        assert_eq!(ep.1.as_deref(), Some("u"));
        assert_eq!(ep.2.as_deref(), Some("p"));

        // Without a Suwayomi JAR, if ProMa-Engines is present it handles manga extensions instead of hitting a dead port.
        let proma_data = root.join("anime-engine").join("data");
        std::fs::create_dir_all(&proma_data).unwrap();
        std::fs::write(proma_data.join("engine.db"), b"fake").unwrap();
        assert!(mgr.use_proma_for_manga());

        // Once the Suwayomi JAR is installed, built-in mode selects Suwayomi.
        std::fs::create_dir_all(suw_dir.join("server").join("v2.4.2373")).unwrap();
        std::fs::write(
            suw_dir.join("server").join("v2.4.2373").join("Suwayomi-Server.jar"),
            b"fake-jar",
        )
        .unwrap();
        assert!(!mgr.use_proma_for_manga());

        assert_eq!(
            extensions::resolve_apk_icon_url(
                "https://github.com/keiyoushi/extensions/raw/repo/index.pb",
                &Value::Null,
                "eu.kanade.tachiyomi.extension.en.atsumaru",
            )
            .as_deref(),
            Some("https://raw.githubusercontent.com/keiyoushi/extensions/repo/icon/eu.kanade.tachiyomi.extension.en.atsumaru.png")
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn engine_filters_work_for_anime_proma_manga_and_suwayomi_graphql() {
        use axum::{routing::{get, post}, Json, Router};

        let captured = Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
        let cap_anime = captured.clone();
        let cap_manga = captured.clone();
        let cap_suw = captured.clone();

        let app = Router::new()
            .route(
                "/sources/42/filters",
                get(|| async {
                    Json(json!([
                        { "type": "select", "name": "Season", "values": ["All", "Winter", "Spring"], "default": 0 },
                        {
                            "type": "group",
                            "name": "Genres",
                            "filters": [
                                { "type": "tristate", "name": "Action", "default": "IGNORE" },
                                { "type": "tristate", "name": "Comedy", "default": "IGNORE" }
                            ]
                        }
                    ]))
                }),
            )
            .route(
                "/sources/42/search",
                post(move |Json(body): Json<Value>| {
                    let cap = cap_anime.clone();
                    async move {
                        cap.lock().unwrap().push(("anime_search".to_string(), body));
                        Json(json!({
                            "animes": [{ "url": "/a/1", "title": "Filtered Anime", "thumbnailUrl": "https://img/a.jpg" }],
                            "hasNextPage": false
                        }))
                    }
                }),
            )
            .route(
                "/manga/sources/99/filters",
                get(|| async {
                    Json(json!([
                        { "type": "select", "name": "Status", "values": ["All", "Ongoing", "Completed"], "default": 0 },
                        { "type": "checkbox", "name": "Official only", "default": false }
                    ]))
                }),
            )
            .route(
                "/manga/sources/99/search",
                post(move |Json(body): Json<Value>| {
                    let cap = cap_manga.clone();
                    async move {
                        cap.lock().unwrap().push(("proma_manga_search".to_string(), body));
                        Json(json!({
                            "mangas": [{ "url": "/m/1", "title": "Filtered ProMa Manga", "thumbnailUrl": "https://img/m.jpg" }],
                            "hasNextPage": false
                        }))
                    }
                }),
            )
            .route(
                "/api/graphql",
                post(move |Json(body): Json<Value>| {
                    let cap = cap_suw.clone();
                    async move {
                        let q = body.get("query").and_then(|v| v.as_str()).unwrap_or("");
                        if q.contains("source(id:") {
                            Json(json!({
                                "data": {
                                    "source": {
                                        "filters": [
                                            { "__typename": "SelectFilter", "name": "Status", "values": ["All", "Completed"], "selectDefault": 0 }
                                        ]
                                    }
                                }
                            }))
                        } else {
                            cap.lock().unwrap().push(("suwayomi_graphql".to_string(), body));
                            Json(json!({
                                "data": {
                                    "fetchSourceManga": {
                                        "hasNextPage": false,
                                        "mangas": [{ "id": 77, "title": "Filtered Suwayomi Manga", "thumbnailUrl": "/api/v1/manga/77/thumbnail" }]
                                    }
                                }
                            }))
                        }
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_handle = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let base_url = format!("http://{addr}");

        let root = std::env::temp_dir().join(format!("pm-filters-e2e-{}", crate::db::new_id()));
        std::fs::create_dir_all(root.join("anime-engine").join("data")).unwrap();
        std::fs::write(root.join("anime-engine").join("data").join("engine.db"), b"fake").unwrap();

        let mgr = EngineManager::new(root.clone(), reqwest::Client::new());
        {
            let mut anime = mgr.anime.lock().await;
            anime.state = "running".to_string();
            anime.live_url = Some(base_url.clone());
            anime.live_token = Some("test-token".to_string());
        }

        // 1. Aniyomi anime filters + filtered browse
        let anime_filters = mgr.anime_source_filters("42").await.unwrap();
        assert_eq!(anime_filters.as_array().unwrap().len(), 2);
        assert_eq!(anime_filters[0]["value"], "f0");
        assert_eq!(anime_filters[1]["value"], "f1");
        assert_eq!(anime_filters[1]["type"], "tri-state");

        let anime_page = mgr
            .anime_source_page(
                "42",
                "popular",
                None,
                None,
                Some(&json!({ "f0": "2", "f1": { "include": ["0"], "exclude": ["1"] } })),
            )
            .await
            .unwrap();
        assert_eq!(anime_page["items"][0]["title"], "Filtered Anime");

        // 2. ProMa-Engines manga filters + filtered browse
        let proma_filters = mgr.suwayomi_source_filters("99").await.unwrap();
        assert_eq!(proma_filters.as_array().unwrap().len(), 2);
        assert_eq!(proma_filters[0]["label"], "Status");
        assert_eq!(proma_filters[1]["type"], "checkbox");

        let proma_page = mgr
            .suwayomi_source_browse(
                "99",
                "POPULAR",
                None,
                None,
                Some(&json!({ "f0": "1", "f1": ["0"] })),
            )
            .await
            .unwrap();
        assert_eq!(proma_page["items"][0]["title"], "Filtered ProMa Manga");

        // 3. External Suwayomi GraphQL filters + filtered browse
        mgr.save_suwayomi_settings(&SuwayomiSettings {
            mode: "external".to_string(),
            url: base_url.clone(),
            username: None,
            password: None,
            start_with_server: false,
            auto_update: false,
            cloudflare_bypass: false,
            memory_mb: 512,
        });
        let suw_filters = mgr.suwayomi_source_filters("101").await.unwrap();
        assert_eq!(suw_filters.as_array().unwrap().len(), 1);
        assert_eq!(suw_filters[0]["value"], "f0");

        let suw_page = mgr
            .suwayomi_source_browse("101", "POPULAR", None, None, Some(&json!({ "f0": "1" })))
            .await
            .unwrap();
        assert_eq!(suw_page["items"][0]["title"], "Filtered Suwayomi Manga");

        // Verify exact wire payloads sent to every engine
        let recorded = captured.lock().unwrap().clone();
        assert_eq!(recorded.len(), 3);
        assert_eq!(recorded[0].0, "anime_search");
        assert_eq!(
            recorded[0].1,
            json!({
                "query": "",
                "filters": [
                    { "position": 0, "selectState": 2 },
                    { "position": 1, "groupChange": { "position": 0, "triState": "INCLUDE" } },
                    { "position": 1, "groupChange": { "position": 1, "triState": "EXCLUDE" } }
                ]
            })
        );
        assert_eq!(recorded[1].0, "proma_manga_search");
        assert_eq!(
            recorded[1].1,
            json!({
                "query": "",
                "filters": [
                    { "position": 0, "selectState": 1 },
                    { "position": 1, "checkBoxState": true }
                ]
            })
        );
        assert_eq!(recorded[2].0, "suwayomi_graphql");
        assert_eq!(recorded[2].1["variables"]["input"]["type"], "SEARCH");
        assert_eq!(
            recorded[2].1["variables"]["input"]["filters"],
            json!([{ "position": 0, "selectState": 1 }])
        );

        server_handle.abort();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn suwayomi_graphql_error_surfaces_cef_and_cloudflare_messages() {
        let cef = json!({
            "data": { "fetchSourceManga": null },
            "errors": [{
                "message": "Exception while fetching data (/fetchSourceManga) : CEF is disabled"
            }]
        });
        let msg = extract_suwayomi_graphql_error(&cef).expect("should extract CEF error");
        assert!(msg.contains("WebView (KCEF)"));

        let cf = json!({
            "data": null,
            "errors": [{
                "message": "Cloudflare bypass currently disabled"
            }]
        });
        let cf_msg = extract_suwayomi_graphql_error(&cf).expect("should extract Cloudflare error");
        assert!(cf_msg.contains("Cloudflare bypass"));

        let ok = json!({ "data": { "fetchSourceManga": { "mangas": [] } } });
        assert!(extract_suwayomi_graphql_error(&ok).is_none());

        let stacked = json!({
            "data": null,
            "errors": [{
                "message": "Exception while fetching data (/fetchSourceManga) : Couldn't read the site's key, try again later\njava.lang.Exception: Couldn't read the site's key, try again later\n\tat eu.kanade.tachiyomi.a.a.a.aW.a(Unknown Source)\n\tat kotlin.coroutines.jvm.internal.BaseContinuationImpl.resumeWith(ContinuationImpl.kt:34)"
            }]
        });
        assert_eq!(
            extract_suwayomi_graphql_error(&stacked).as_deref(),
            Some("Suwayomi: Couldn't read the site's key, try again later")
        );
    }

    #[tokio::test]
    async fn idle_suwayomi_keeps_cached_discover_sources_until_turned_off() {
        use axum::{routing::post, Json, Router};

        let app = Router::new().route(
            "/api/graphql",
            post(|| async {
                Json(json!({
                    "data": {
                        "sources": {
                            "nodes": [
                                { "id": "0", "name": "Local source", "lang": "localsourcelang", "iconUrl": "", "isNsfw": false, "supportsLatest": true, "baseUrl": "" },
                                { "id": "701", "name": "Atsumaru", "lang": "en", "iconUrl": "/api/v1/extension/icon/eu.kanade.tachiyomi.extension.en.atsumaru", "isNsfw": false, "supportsLatest": true, "baseUrl": "https://atsu.moe" }
                            ]
                        }
                    }
                }))
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let root = std::env::temp_dir().join(format!("pm-idle-sources-{}", crate::db::new_id()));
        let suw_dir = root.join("suwayomi-engine");
        std::fs::create_dir_all(suw_dir.join("server").join("v2.4.2373")).unwrap();
        std::fs::write(
            suw_dir.join("server").join("v2.4.2373").join("Suwayomi-Server.jar"),
            b"fake-jar",
        )
        .unwrap();
        std::fs::create_dir_all(suw_dir.join("data")).unwrap();
        std::fs::write(
            suw_dir.join("data").join("server.conf"),
            format!("server.ip = \"127.0.0.1\"\nserver.port = {port}\n"),
        )
        .unwrap();
        std::fs::write(
            root.join("suwayomi.json"),
            r#"{"mode":"built-in","enabled":true,"url":"http://127.0.0.1:4567"}"#,
        )
        .unwrap();

        let mgr = EngineManager::new(root.clone(), reqwest::Client::new());

        // 1. Live Suwayomi lists Atsumaru and writes standby cache.
        let live = mgr.list_suwayomi_sources().await;
        assert_eq!(live.len(), 1);
        assert_eq!(live[0]["id"], "suwayomi-701");
        assert_eq!(live[0]["name"], "Atsumaru");
        assert!(suw_dir.join("cached-sources.json").is_file());

        // 2. Simulate idle sleep by stopping the mock Suwayomi server.
        handle.abort();
        let _ = handle.await;

        // Discover sources must STILL appear from standby cache (with dead loopback icon cleared
        // and pkg preserved so public repo icons can still resolve).
        let standby = mgr.list_suwayomi_sources().await;
        assert_eq!(standby.len(), 1);
        assert_eq!(standby[0]["id"], "suwayomi-701");
        assert_eq!(standby[0]["name"], "Atsumaru");
        assert!(standby[0]["icon_url"].is_null());
        assert_eq!(standby[0]["pkg"], "eu.kanade.tachiyomi.extension.en.atsumaru");

        // 3. Explicitly turning Suwayomi off clears standby sources.
        mgr.save_suwayomi_settings(&SuwayomiSettings {
            mode: "off".to_string(),
            ..SuwayomiSettings::default()
        });
        assert!(mgr.list_suwayomi_sources().await.is_empty());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn parse_java_major_version_accepts_21_plus_and_rejects_older_jvms() {
        assert_eq!(
            parse_java_major_version("openjdk version \"21.0.5\" 2024-10-15 LTS\nOpenJDK Runtime Environment"),
            Some(21)
        );
        assert_eq!(
            parse_java_major_version("java version \"17.0.12\" 2024-07-16 LTS"),
            Some(17)
        );
        assert_eq!(
            parse_java_major_version("openjdk version \"1.8.0_412\""),
            Some(1)
        );
        assert_eq!(parse_java_major_version("no version here"), None);
    }

    #[tokio::test]
    async fn live_proma_manga_sources_preserve_pkg_for_icon_enrichment() {
        use axum::{routing::get, Json, Router};

        let app = Router::new().route(
            "/manga/sources",
            get(|| async {
                Json(json!([{
                    "id": "5555",
                    "name": "Comix",
                    "lang": "en",
                    "baseUrl": "https://comix.example",
                    "supportsLatest": true,
                    "pkg": "eu.kanade.tachiyomi.extension.en.comix",
                    "nsfw": false
                }]))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let root = std::env::temp_dir().join(format!("pm-proma-pkg-{}", crate::db::new_id()));
        std::fs::create_dir_all(root.join("anime-engine").join("data")).unwrap();
        std::fs::write(root.join("anime-engine").join("data").join("engine.db"), b"fake").unwrap();

        let mgr = EngineManager::new(root.clone(), reqwest::Client::new());
        {
            let mut anime = mgr.anime.lock().await;
            anime.state = "running".to_string();
            anime.live_url = Some(format!("http://{addr}"));
            anime.live_token = Some("test-token".to_string());
        }

        let sources = mgr.list_suwayomi_sources().await;
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0]["id"], "suwayomi-5555");
        assert_eq!(sources[0]["pkg"], "eu.kanade.tachiyomi.extension.en.comix");

        handle.abort();
        let _ = std::fs::remove_dir_all(&root);
    }
}
