//! Native Rust extension sandbox pool driving `pm-sandbox` (QuickJS-NG) workers (~1.2 MB each).
//!
//! Enforces:
//! - SHA-256 bundle hash verification against `installed_extensions.source_code_hash`
//! - Per-source host allowlist + SSRF validation on every request and redirect hop
//! - Global warm worker LRU cap (default 2) + 60s idle auto-sleep
//! - Disk-persisted `capabilities-cache.json` keyed by `source_code_hash`
//! - Stored browser session cookies & Cloudflare challenge detection (`CHALLENGE_REQUIRED`)

use crate::ssrf::validate_public_http_url;
use crate::{crypto, db};
use base64::Engine;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};
use url::Url;

const MAX_WARM_WORKERS: usize = 2;
const WORKER_IDLE_SECS: u64 = 60;
const CALL_TIMEOUT_SECS: u64 = 35;
const MAX_REDIRECTS: usize = 5;
const MAX_RESPONSE_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct InstalledSourceSpec {
    pub installed_id: String,
    pub source_key: String,
    pub name: String,
    pub lang: String,
    pub base_url: String,
    pub is_nsfw: bool,
    pub kind: String,
    pub source_code_hash: String,
    pub allowed_hosts: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    #[serde(default = "default_path")]
    pub path: String,
    #[serde(default)]
    pub expires: Option<f64>,
    #[serde(default, rename = "hostOnly", alias = "host_only")]
    pub host_only: bool,
    #[serde(default, rename = "httpOnly", alias = "http_only")]
    pub http_only: bool,
    #[serde(default)]
    pub secure: bool,
}

fn default_path() -> String {
    "/".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BrowserSessionRecord {
    pub user_agent: Option<String>,
    pub cookies: Vec<StoredCookie>,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SourceCallError {
    pub message: String,
    pub code: Option<String>,
    pub status_code: Option<u16>,
    pub url: Option<String>,
}

impl SourceCallError {
    pub fn plain(msg: impl Into<String>) -> Self {
        Self {
            message: msg.into(),
            code: None,
            status_code: None,
            url: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind")]
enum ChildMsg {
    #[serde(rename = "source-call")]
    SourceCall {
        id: u64,
        ok: bool,
        #[serde(default)]
        result: Value,
        #[serde(default)]
        error: Option<Value>,
    },
    #[serde(rename = "fetch")]
    Fetch {
        id: u64,
        url: String,
        method: String,
        #[serde(default)]
        headers: HashMap<String, String>,
        #[serde(default)]
        body: Option<String>,
        #[serde(default, rename = "callId")]
        call_id: Option<u64>,
    },
    #[serde(rename = "fetch-abort")]
    FetchAbort {
        #[allow(dead_code)]
        id: u64,
    },
}

struct WorkerHandle {
    worker_id: u64,
    hash: String,
    last_used: Mutex<Instant>,
    stdin: Arc<Mutex<ChildStdin>>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, SourceCallError>>>>>,
    challenged_calls: Arc<Mutex<HashMap<u64, String>>>,
    stderr_tail: Arc<Mutex<Vec<String>>>,
    in_flight: AtomicUsize,
    next_id: AtomicU64,
    child: Mutex<Child>,
}

struct InFlightGuard {
    worker: Arc<WorkerHandle>,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.worker.in_flight.fetch_sub(1, Ordering::AcqRel);
    }
}

impl WorkerHandle {
    fn acquire(self: &Arc<Self>) -> InFlightGuard {
        self.in_flight.fetch_add(1, Ordering::AcqRel);
        InFlightGuard {
            worker: Arc::clone(self),
        }
    }

    async fn is_idle(&self) -> bool {
        self.in_flight.load(Ordering::Acquire) == 0 && self.pending.lock().await.is_empty()
    }

    async fn kill(&self) {
        let mut child = self.child.lock().await;
        let _ = child.kill().await;
    }

    async fn last_stderr(&self) -> Option<String> {
        let tail = self.stderr_tail.lock().await;
        tail.last().cloned()
    }
}

#[derive(Clone)]
pub struct SandboxPool {
    sandbox_bin: PathBuf,
    extensions_dir: PathBuf,
    data_dir: PathBuf,
    db_path: Option<PathBuf>,
    http: reqwest::Client,
    workers: Arc<Mutex<HashMap<String, Arc<WorkerHandle>>>>,
    spawn_locks: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
    next_worker_id: Arc<AtomicU64>,
    sessions: Arc<Mutex<HashMap<String, BrowserSessionRecord>>>,
    network_ua: Arc<Mutex<Option<String>>>,
}

fn is_host_allowed(hostname: &str, allowed: &[String]) -> bool {
    let lower = hostname.to_ascii_lowercase();
    allowed.iter().any(|raw| {
        let a = raw.to_ascii_lowercase();
        lower == a || lower.ends_with(&format!(".{a}"))
    })
}

fn looks_like_cf_challenge(status: u16, headers: &HeaderMap, body: &[u8]) -> bool {
    if status != 403 && status != 503 {
        return false;
    }
    if headers
        .get("cf-mitigated")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("challenge"))
    {
        return true;
    }
    let sniff = String::from_utf8_lossy(&body[..body.len().min(16 * 1024)]);
    sniff.contains("Just a moment")
        || sniff.contains("_cf_chl_opt")
        || sniff.contains("challenge-platform")
}

fn hex_sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

impl SandboxPool {
    pub fn new(sandbox_bin: PathBuf, extensions_dir: PathBuf, data_dir: PathBuf) -> Self {
        let http = crate::ssrf::public_http_builder()
            .timeout(Duration::from_secs(25))
            .build()
            .expect("build sandbox fetch client");

        let sessions_map = load_sessions_from_disk(&data_dir);
        let ua = load_network_ua_from_disk(&data_dir);

        let pool = Self {
            sandbox_bin,
            extensions_dir,
            data_dir,
            db_path: None,
            http,
            workers: Arc::new(Mutex::new(HashMap::new())),
            spawn_locks: Arc::new(Mutex::new(HashMap::new())),
            next_worker_id: Arc::new(AtomicU64::new(1)),
            sessions: Arc::new(Mutex::new(sessions_map)),
            network_ua: Arc::new(Mutex::new(ua)),
        };

        // Background reaper puts idle workers to sleep after WORKER_IDLE_SECS.
        let reaper_workers = Arc::clone(&pool.workers);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(20));
            loop {
                interval.tick().await;
                let mut to_kill = Vec::new();
                {
                    let mut guard = reaper_workers.lock().await;
                    let mut remove_keys = Vec::new();
                    for (key, handle) in guard.iter() {
                        if handle.is_idle().await
                            && handle.last_used.lock().await.elapsed()
                                >= Duration::from_secs(WORKER_IDLE_SECS)
                        {
                            remove_keys.push(key.clone());
                        }
                    }
                    for key in remove_keys {
                        if let Some(h) = guard.remove(&key) {
                            to_kill.push(h);
                        }
                    }
                }
                for h in to_kill {
                    h.kill().await;
                }
            }
        });

        pool
    }

    pub fn with_db_path(mut self, db_path: PathBuf) -> Self {
        self.db_path = Some(db_path);
        self
    }

    pub fn sandbox_bin_available(&self) -> bool {
        self.sandbox_bin.exists()
    }

    pub async fn set_network_user_agent(&self, ua: Option<String>) {
        *self.network_ua.lock().await = ua.filter(|s| !s.trim().is_empty());
    }

    pub async fn get_browser_session(&self, source_key: &str) -> Option<BrowserSessionRecord> {
        if let Some(ref db_path) = self.db_path {
            if let Some(from_db) = load_session_from_sqlite(db_path, &self.data_dir, source_key) {
                return Some(from_db);
            }
        }
        self.sessions.lock().await.get(source_key).cloned()
    }

    pub async fn save_browser_session(&self, source_key: &str, record: BrowserSessionRecord) {
        if let Some(ref db_path) = self.db_path {
            save_session_to_sqlite(db_path, &self.data_dir, source_key, &record);
            // Remove any legacy plaintext cookie file once encrypted SQLite storage is active.
            let _ = std::fs::remove_file(sessions_file(&self.data_dir));
            self.sessions.lock().await.insert(source_key.to_string(), record);
            return;
        }
        let mut guard = self.sessions.lock().await;
        guard.insert(source_key.to_string(), record);
    }

    pub async fn clear_browser_session(&self, source_key: &str) {
        if let Some(ref db_path) = self.db_path {
            clear_session_in_sqlite(db_path, source_key);
            let _ = std::fs::remove_file(sessions_file(&self.data_dir));
        }
        let mut guard = self.sessions.lock().await;
        guard.remove(source_key);
    }

    /// Returns unexpired `cf_clearance` session cookies and the matching User-Agent for `url`,
    /// searching both in-memory sessions and persisted SQLite browser sessions.
    pub async fn clearance_for_url(&self, raw_url: &str) -> Option<(Vec<StoredCookie>, String)> {
        let parsed = Url::parse(raw_url).ok()?;
        let host = parsed.host_str()?.trim_end_matches('.').to_ascii_lowercase();
        if host.is_empty() {
            return None;
        }
        let now_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs_f64())
            .unwrap_or(0.0);

        let mut candidates: HashMap<String, BrowserSessionRecord> =
            if let Some(ref db_path) = self.db_path {
                load_all_sessions_from_sqlite(db_path, &self.data_dir)
            } else {
                HashMap::new()
            };
        for (k, v) in self.sessions.lock().await.iter() {
            candidates.insert(k.clone(), v.clone());
        }

        let mut ordered: Vec<BrowserSessionRecord> = candidates.into_values().collect();
        ordered.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        let fallback_ua = self.network_ua.lock().await.clone();

        for session in ordered {
            let matching: Vec<StoredCookie> = session
                .cookies
                .into_iter()
                .filter(|cookie| {
                    cookie_matches_host(cookie, &host)
                        && cookie
                            .expires
                            .is_none_or(|exp| exp <= 0.0 || exp > now_secs)
                })
                .collect();
            let has_clearance = matching
                .iter()
                .any(|c| c.name.eq_ignore_ascii_case("cf_clearance") && !c.value.trim().is_empty());
            if !has_clearance {
                continue;
            }
            let ua = session
                .user_agent
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .or_else(|| fallback_ua.clone())
                .unwrap_or_else(|| {
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36".to_string()
                });
            return Some((matching, ua));
        }
        None
    }

    pub async fn dispose_source(&self, source_key: &str) {
        let handle = self.workers.lock().await.remove(source_key);
        if let Some(h) = handle {
            h.kill().await;
        }
    }

    pub async fn shutdown_all(&self) {
        let drained: Vec<_> = {
            let mut guard = self.workers.lock().await;
            guard.drain().map(|(_, h)| h).collect()
        };
        for h in drained {
            h.kill().await;
        }
    }

    async fn dispose_worker_if_same(&self, source_key: &str, worker_id: u64) {
        let handle = {
            let mut guard = self.workers.lock().await;
            if guard.get(source_key).is_some_and(|w| w.worker_id == worker_id) {
                guard.remove(source_key)
            } else {
                None
            }
        };
        if let Some(h) = handle {
            h.kill().await;
        }
    }

    async fn spawn_lock_for(&self, source_key: &str) -> Arc<Mutex<()>> {
        let mut locks = self.spawn_locks.lock().await;
        Arc::clone(
            locks
                .entry(source_key.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    pub async fn call(
        &self,
        spec: &InstalledSourceSpec,
        method: &str,
        args: Vec<Value>,
    ) -> Result<Value, SourceCallError> {
        // Fast path: disk-cached capabilities avoid spawning any worker.
        if method == "getCapabilities" {
            if let Some(cached) = self.read_cached_capabilities(&spec.source_code_hash) {
                return Ok(cached);
            }
        }

        // Retry once automatically if a warm worker exited right as we tried to use it.
        match self.call_once(spec, method, &args).await {
            Ok(val) => Ok(val),
            Err((_err, true)) => self.call_once(spec, method, &args).await.map_err(|(e, _)| e),
            Err((err, false)) => Err(err),
        }
    }

    async fn call_once(
        &self,
        spec: &InstalledSourceSpec,
        method: &str,
        args: &[Value],
    ) -> Result<Value, (SourceCallError, bool)> {
        let (worker, _guard) = self.get_or_spawn(spec).await.map_err(|e| (e, false))?;
        *worker.last_used.lock().await = Instant::now();
        let id = worker.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        worker.pending.lock().await.insert(id, tx);

        let payload = json!({
            "kind": "source-call",
            "id": id,
            "method": method,
            "args": args,
        });
        let mut line = serde_json::to_string(&payload)
            .map_err(|e| (SourceCallError::plain(format!("Serialize call failed: {e}")), false))?;
        line.push('\n');

        {
            let mut stdin = worker.stdin.lock().await;
            if let Err(e) = stdin.write_all(line.as_bytes()).await {
                worker.pending.lock().await.remove(&id);
                self.dispose_worker_if_same(&spec.source_key, worker.worker_id)
                    .await;
                return Err((SourceCallError::plain(format!("Sandbox IPC write failed: {e}")), true));
            }
            let _ = stdin.flush().await;
        }

        let outcome = tokio::time::timeout(Duration::from_secs(CALL_TIMEOUT_SECS), rx).await;
        *worker.last_used.lock().await = Instant::now();

        match outcome {
            Ok(Ok(Ok(val))) => {
                if method == "getCapabilities" {
                    self.write_cached_capabilities(&spec.source_code_hash, &val);
                }
                Ok(val)
            }
            Ok(Ok(Err(mut err))) => {
                if let Some(ch_url) = worker.challenged_calls.lock().await.remove(&id) {
                    err.code = Some("CHALLENGE_REQUIRED".to_string());
                    err.url = Some(ch_url);
                    err.message = format!(
                        "{} is asking for a browser check (Cloudflare). Open the source in a browser to pass it, then try again.",
                        spec.name
                    );
                }
                let retryable = err.code.as_deref() == Some("WORKER_EXITED");
                Err((err, retryable))
            }
            Ok(Err(_)) => {
                let detail = worker.last_stderr().await;
                self.dispose_worker_if_same(&spec.source_key, worker.worker_id)
                    .await;
                let msg = match detail {
                    Some(d) => format!("Sandboxed source \"{}\" exited before responding ({d})", spec.source_key),
                    None => format!("Sandboxed source \"{}\" exited before responding", spec.source_key),
                };
                Err((
                    SourceCallError {
                        message: msg,
                        code: Some("WORKER_EXITED".to_string()),
                        status_code: None,
                        url: None,
                    },
                    true,
                ))
            }
            Err(_) => {
                worker.pending.lock().await.remove(&id);
                self.dispose_worker_if_same(&spec.source_key, worker.worker_id)
                    .await;
                Err((
                    SourceCallError {
                        message: format!("{} took too long to respond. Try again.", spec.name),
                        code: Some("TIMEOUT".to_string()),
                        status_code: Some(504),
                        url: None,
                    },
                    false,
                ))
            }
        }
    }

    async fn get_or_spawn(
        &self,
        spec: &InstalledSourceSpec,
    ) -> Result<(Arc<WorkerHandle>, InFlightGuard), SourceCallError> {
        // Fast path: reuse an already-warm worker and atomically mark it in-flight.
        {
            let guard = self.workers.lock().await;
            if let Some(existing) = guard.get(&spec.source_key) {
                if existing.hash == spec.source_code_hash {
                    let inflight = existing.acquire();
                    return Ok((Arc::clone(existing), inflight));
                }
            }
        }

        // Serialize spawns per source_key so concurrent cold requests share one worker
        // instead of racing and killing each other's in-flight process.
        let spawn_lock = self.spawn_lock_for(&spec.source_key).await;
        let _spawn_guard = spawn_lock.lock().await;

        // Re-check after acquiring the per-source spawn lock.
        {
            let guard = self.workers.lock().await;
            if let Some(existing) = guard.get(&spec.source_key) {
                if existing.hash == spec.source_code_hash {
                    let inflight = existing.acquire();
                    return Ok((Arc::clone(existing), inflight));
                }
            }
        }

        if !self.sandbox_bin.exists() {
            return Err(SourceCallError::plain(format!(
                "Rust sandbox binary not found at {}",
                self.sandbox_bin.display()
            )));
        }

        let bundle_path = self
            .extensions_dir
            .join(&spec.installed_id)
            .join("bundle.js");
        let bytes = tokio::fs::read(&bundle_path).await.map_err(|e| {
            SourceCallError::plain(format!(
                "Could not read bundle for \"{}\": {e}",
                spec.source_key
            ))
        })?;
        let actual_hash = hex_sha256(&bytes);
        if actual_hash != spec.source_code_hash {
            return Err(SourceCallError::plain(format!(
                "Bundle integrity mismatch for \"{}\" — reinstall the source",
                spec.source_key
            )));
        }

        // Evict oldest idle worker when pool is at capacity (never evicting active workers).
        let mut evicted = Vec::new();
        {
            let mut guard = self.workers.lock().await;
            if let Some(stale) = guard.remove(&spec.source_key) {
                evicted.push(stale);
            }
            while guard.len() >= MAX_WARM_WORKERS {
                let mut oldest: Option<(String, Instant)> = None;
                for (k, w) in guard.iter() {
                    if !w.is_idle().await {
                        continue;
                    }
                    let ts = *w.last_used.lock().await;
                    if oldest.as_ref().is_none_or(|(_, prev)| ts < *prev) {
                        oldest = Some((k.clone(), ts));
                    }
                }
                if let Some((evict_key, _)) = oldest {
                    if let Some(w) = guard.remove(&evict_key) {
                        evicted.push(w);
                    }
                } else {
                    break;
                }
            }
        }
        for w in evicted {
            w.kill().await;
        }

        let mut cmd = Command::new(&self.sandbox_bin);
        cmd.arg(&bundle_path)
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| SourceCallError::plain(format!("Failed to spawn pm-sandbox: {e}")))?;

        let stdin = Arc::new(Mutex::new(child.stdin.take().ok_or_else(|| {
            SourceCallError::plain("pm-sandbox stdin unavailable")
        })?));
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| SourceCallError::plain("pm-sandbox stdout unavailable"))?;
        let stderr = child.stderr.take();

        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, SourceCallError>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let challenged_calls: Arc<Mutex<HashMap<u64, String>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let stderr_tail: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let worker_id = self.next_worker_id.fetch_add(1, Ordering::Relaxed);

        if let Some(stderr_pipe) = stderr {
            let tail_ref = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr_pipe).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let mut buf = tail_ref.lock().await;
                    if buf.len() >= 10 {
                        buf.remove(0);
                    }
                    buf.push(trimmed.to_string());
                }
            });
        }

        let handle = Arc::new(WorkerHandle {
            worker_id,
            hash: spec.source_code_hash.clone(),
            last_used: Mutex::new(Instant::now()),
            stdin: Arc::clone(&stdin),
            pending: Arc::clone(&pending),
            challenged_calls: Arc::clone(&challenged_calls),
            stderr_tail: Arc::clone(&stderr_tail),
            in_flight: AtomicUsize::new(0),
            next_id: AtomicU64::new(1),
            child: Mutex::new(child),
        });
        let inflight = handle.acquire();

        // Reader task for stdout JSON-lines from pm-sandbox.
        let pool_clone = self.clone();
        let spec_clone = spec.clone();
        let workers_ref = Arc::clone(&self.workers);
        let stdin_ref = Arc::clone(&stdin);
        let pending_ref = Arc::clone(&pending);
        let challenged_ref = Arc::clone(&challenged_calls);
        let stderr_ref = Arc::clone(&stderr_tail);

        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.trim().is_empty() {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<ChildMsg>(&line) else {
                    continue;
                };
                match msg {
                    ChildMsg::SourceCall {
                        id,
                        ok,
                        result,
                        error,
                    } => {
                        if let Some(tx) = pending_ref.lock().await.remove(&id) {
                            if ok {
                                let _ = tx.send(Ok(result));
                            } else {
                                let err_v = error.unwrap_or(Value::Null);
                                let err = SourceCallError {
                                    message: err_v
                                        .get("message")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("Source error")
                                        .to_string(),
                                    code: err_v
                                        .get("code")
                                        .and_then(|v| v.as_str())
                                        .map(ToString::to_string),
                                    status_code: err_v
                                        .get("statusCode")
                                        .and_then(|v| v.as_u64())
                                        .map(|n| n as u16),
                                    url: err_v
                                        .get("url")
                                        .and_then(|v| v.as_str())
                                        .map(ToString::to_string),
                                };
                                let _ = tx.send(Err(err));
                            }
                        }
                    }
                    ChildMsg::Fetch {
                        id,
                        url,
                        method,
                        headers,
                        body,
                        call_id,
                    } => {
                        let pool = pool_clone.clone();
                        let spec = spec_clone.clone();
                        let stdin = Arc::clone(&stdin_ref);
                        let challenged = Arc::clone(&challenged_ref);
                        tokio::spawn(async move {
                            let reply = pool
                                .execute_proxied_fetch(
                                    &spec,
                                    id,
                                    &url,
                                    &method,
                                    headers,
                                    body,
                                    call_id,
                                    &challenged,
                                )
                                .await;
                            if let Ok(mut out) = serde_json::to_string(&reply) {
                                out.push('\n');
                                let mut s = stdin.lock().await;
                                let _ = s.write_all(out.as_bytes()).await;
                                let _ = s.flush().await;
                            }
                        });
                    }
                    ChildMsg::FetchAbort { .. } => {}
                }
            }
            // Worker exited: fail remaining pending calls and evict only THIS worker from map.
            let last_err = stderr_ref.lock().await.last().cloned();
            let exit_msg = match last_err {
                Some(d) => format!("Sandbox worker exited ({d})"),
                None => "Sandbox worker exited".to_string(),
            };
            let mut p = pending_ref.lock().await;
            for (_, tx) in p.drain() {
                let _ = tx.send(Err(SourceCallError {
                    message: exit_msg.clone(),
                    code: Some("WORKER_EXITED".to_string()),
                    status_code: None,
                    url: None,
                }));
            }
            let mut wguard = workers_ref.lock().await;
            if wguard
                .get(&spec_clone.source_key)
                .is_some_and(|w| w.worker_id == worker_id)
            {
                wguard.remove(&spec_clone.source_key);
            }
        });

        self.workers
            .lock()
            .await
            .insert(spec.source_key.clone(), Arc::clone(&handle));
        Ok((handle, inflight))
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_proxied_fetch(
        &self,
        spec: &InstalledSourceSpec,
        id: u64,
        raw_url: &str,
        raw_method: &str,
        source_headers: HashMap<String, String>,
        body: Option<String>,
        call_id: Option<u64>,
        challenged_calls: &Arc<Mutex<HashMap<u64, String>>>,
    ) -> Value {
        let mut current_url = match Url::parse(raw_url) {
            Ok(u) => u,
            Err(e) => {
                return json!({ "kind": "fetch", "id": id, "ok": false, "error": format!("Invalid URL: {e}") });
            }
        };
        let original_origin = current_url.origin();
        let mut current_method = raw_method.to_ascii_uppercase();
        let mut current_body = body;
        let session = self.get_browser_session(&spec.source_key).await;
        let custom_ua = self.network_ua.lock().await.clone();

        for hops in 0..=MAX_REDIRECTS {
            let host = current_url.host_str().unwrap_or("");
            if !is_host_allowed(host, &spec.allowed_hosts) {
                return json!({
                    "kind": "fetch",
                    "id": id,
                    "ok": false,
                    "error": format!("Host \"{host}\" is not in this source's allowlist"),
                });
            }
            if let Err(msg) = validate_public_http_url(current_url.as_str()).await {
                return json!({ "kind": "fetch", "id": id, "ok": false, "error": msg });
            }

            let method = match reqwest::Method::from_bytes(current_method.as_bytes()) {
                Ok(m) => m,
                Err(e) => {
                    return json!({ "kind": "fetch", "id": id, "ok": false, "error": format!("Invalid method: {e}") });
                }
            };

            let mut header_map = HeaderMap::new();
            for (k, v) in &source_headers {
                let lower = k.to_ascii_lowercase();
                if current_url.origin() != original_origin
                    && !matches!(lower.as_str(), "accept" | "user-agent" | "range")
                {
                    continue;
                }
                // Let reqwest manage Accept-Encoding so gzip/brotli/deflate auto-decompression stays active.
                if matches!(
                    lower.as_str(),
                    "accept-encoding" | "host" | "content-length" | "connection"
                ) {
                    continue;
                }
                if let (Ok(name), Ok(val)) = (
                    HeaderName::from_bytes(k.as_bytes()),
                    HeaderValue::from_str(v),
                ) {
                    header_map.insert(name, val);
                }
            }
            if !header_map.contains_key(reqwest::header::USER_AGENT) {
                let ua = session
                    .as_ref()
                    .and_then(|s| s.user_agent.as_deref())
                    .or(custom_ua.as_deref())
                    .unwrap_or("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36");
                if let Ok(val) = HeaderValue::from_str(ua) {
                    header_map.insert(reqwest::header::USER_AGENT, val);
                }
            } else if let Some(ua) = session.as_ref().and_then(|s| s.user_agent.as_deref()) {
                if let Ok(val) = HeaderValue::from_str(ua) {
                    header_map.insert(reqwest::header::USER_AGENT, val);
                }
            }
            if let Some(sess) = session.as_ref().filter(|_| current_url.origin() == original_origin) {
                let matching: Vec<String> = sess
                    .cookies
                    .iter()
                    .filter(|c| {
                        let d = c.domain.trim_start_matches('.').to_ascii_lowercase();
                        let h = host.to_ascii_lowercase();
                        h == d || h.ends_with(&format!(".{d}"))
                    })
                    .map(|c| format!("{}={}", c.name, c.value))
                    .collect();
                if !matching.is_empty() {
                    let existing = header_map
                        .get(reqwest::header::COOKIE)
                        .and_then(|v| v.to_str().ok())
                        .map(ToString::to_string);
                    let merged = match existing {
                        Some(own) => format!("{own}; {}", matching.join("; ")),
                        None => matching.join("; "),
                    };
                    if let Ok(val) = HeaderValue::from_str(&merged) {
                        header_map.insert(reqwest::header::COOKIE, val);
                    }
                }
            }

            let mut req = self.http.request(method, current_url.clone()).headers(header_map);
            if let Some(ref b) = current_body {
                req = req.body(b.clone());
            }

            let resp = match req.send().await {
                Ok(r) => r,
                Err(e) => {
                    return json!({ "kind": "fetch", "id": id, "ok": false, "error": format!("Fetch failed: {e}") });
                }
            };

            let status = resp.status().as_u16();
            if matches!(status, 301 | 302 | 303 | 307 | 308) {
                if hops >= MAX_REDIRECTS {
                    return json!({ "kind": "fetch", "id": id, "ok": false, "error": "Too many redirects" });
                }
                if let Some(loc) = resp.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()) {
                    if let Ok(next) = current_url.join(loc) {
                        let converts_to_get = status == 303
                            || ((status == 301 || status == 302) && current_method == "POST");
                        if next.origin() != current_url.origin()
                            && !converts_to_get
                            && (!matches!(current_method.as_str(), "GET" | "HEAD") || current_body.is_some())
                        {
                            return json!({ "kind": "fetch", "id": id, "ok": false, "error": "Cross-origin redirects cannot repeat a request body" });
                        }
                        current_url = next;
                        if status == 303 || ((status == 301 || status == 302) && current_method == "POST") {
                            current_method = "GET".to_string();
                            current_body = None;
                        }
                        continue;
                    }
                }
            }

            let status_text = resp.status().canonical_reason().unwrap_or("").to_string();
            let resp_headers = resp.headers().clone();
            if resp.content_length().is_some_and(|len| len > MAX_RESPONSE_BYTES as u64) {
                return json!({ "kind": "fetch", "id": id, "ok": false, "error": "Response exceeded proxy size limit" });
            }
            let mut resp = resp;
            let mut bytes = Vec::new();
            loop {
                match resp.chunk().await {
                    Ok(Some(chunk)) => {
                        if chunk.len() > MAX_RESPONSE_BYTES - bytes.len() {
                            return json!({ "kind": "fetch", "id": id, "ok": false, "error": "Response exceeded proxy size limit" });
                        }
                        bytes.extend_from_slice(&chunk);
                    }
                    Ok(None) => break,
                    Err(e) => {
                        return json!({ "kind": "fetch", "id": id, "ok": false, "error": format!("Failed reading body: {e}") });
                    }
                }
            }

            if looks_like_cf_challenge(status, &resp_headers, &bytes) {
                if let Some(cid) = call_id {
                    challenged_calls
                        .lock()
                        .await
                        .insert(cid, current_url.to_string());
                }
            }

            let mut out_headers = HashMap::new();
            for (k, v) in &resp_headers {
                let lower = k.as_str().to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "set-cookie" | "set-cookie2" | "content-encoding" | "content-length"
                ) {
                    continue;
                }
                if let Ok(vs) = v.to_str() {
                    out_headers.insert(lower, vs.to_string());
                }
            }

            return json!({
                "kind": "fetch",
                "id": id,
                "ok": true,
                "status": status,
                "statusText": status_text,
                "headers": out_headers,
                "bodyBase64": base64::engine::general_purpose::STANDARD.encode(&bytes),
            });
        }

        json!({ "kind": "fetch", "id": id, "ok": false, "error": "Too many redirects" })
    }

    fn capabilities_cache_file(&self) -> PathBuf {
        self.extensions_dir.join("capabilities-cache.json")
    }

    pub fn read_cached_capabilities(&self, hash: &str) -> Option<Value> {
        let raw = std::fs::read_to_string(self.capabilities_cache_file()).ok()?;
        let map: HashMap<String, Value> = serde_json::from_str(&raw).ok()?;
        map.get(hash).cloned()
    }

    fn write_cached_capabilities(&self, hash: &str, caps: &Value) {
        let path = self.capabilities_cache_file();
        let mut map: HashMap<String, Value> = std::fs::read_to_string(&path)
            .ok()
            .and_then(|r| serde_json::from_str(&r).ok())
            .unwrap_or_default();
        map.insert(hash.to_string(), caps.clone());
        if let Ok(raw) = serde_json::to_string_pretty(&map) {
            let _ = std::fs::create_dir_all(path.parent().unwrap_or_else(|| Path::new(".")));
            let _ = std::fs::write(&path, raw);
        }
    }
}

fn sessions_file(data_dir: &Path) -> PathBuf {
    data_dir.join("source-browser-sessions.json")
}

fn load_sessions_from_disk(data_dir: &Path) -> HashMap<String, BrowserSessionRecord> {
    std::fs::read_to_string(sessions_file(data_dir))
        .ok()
        .and_then(|r| serde_json::from_str(&r).ok())
        .unwrap_or_default()
}

fn cookie_matches_host(cookie: &StoredCookie, host: &str) -> bool {
    let raw_dom = cookie.domain.trim();
    let dom = raw_dom.trim_start_matches('.').to_ascii_lowercase();
    if dom.is_empty() {
        return false;
    }
    if cookie.host_only {
        host == dom
    } else {
        host == dom || host.ends_with(&format!(".{dom}"))
    }
}

fn load_all_sessions_from_sqlite(
    db_path: &Path,
    data_dir: &Path,
) -> HashMap<String, BrowserSessionRecord> {
    let mut out: HashMap<String, BrowserSessionRecord> = HashMap::new();
    let Ok(conn) = db::open_db(db_path) else {
        return out;
    };
    let Ok(mut stmt) = conn.prepare(
        "SELECT source_key, cookies_encrypted, user_agent, updated_at
         FROM source_browser_sessions
         ORDER BY updated_at DESC",
    ) else {
        return out;
    };
    let rows: Vec<(String, String, String, String)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .collect();
    for (source_key, enc, ua, upd) in rows {
        let Ok(dec) = crypto::decrypt_secret(data_dir, &enc) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<Vec<StoredCookie>>(&dec) else {
            continue;
        };
        if parsed.is_empty() {
            continue;
        }
        let entry = out.entry(source_key).or_default();
        if entry.user_agent.is_none() && !ua.is_empty() {
            entry.user_agent = Some(ua);
        }
        if entry.updated_at.is_none() && !upd.is_empty() {
            entry.updated_at = Some(upd);
        }
        entry.cookies.extend(parsed);
    }
    out
}

fn load_session_from_sqlite(
    db_path: &Path,
    data_dir: &Path,
    source_key: &str,
) -> Option<BrowserSessionRecord> {
    let conn = db::open_db(db_path).ok()?;
    let mut stmt = conn
        .prepare(
            "SELECT cookies_encrypted, user_agent, updated_at
             FROM source_browser_sessions
             WHERE source_key = ?1
             ORDER BY updated_at DESC",
        )
        .ok()?;
    let rows: Vec<(String, String, String)> = stmt
        .query_map(rusqlite::params![source_key], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .ok()?
        .flatten()
        .collect();
    if rows.is_empty() {
        return None;
    }
    let mut cookies = Vec::new();
    let mut user_agent: Option<String> = None;
    let mut updated_at: Option<String> = None;
    for (enc, ua, upd) in rows {
        if user_agent.is_none() && !ua.is_empty() {
            user_agent = Some(ua);
        }
        if updated_at.is_none() && !upd.is_empty() {
            updated_at = Some(upd);
        }
        if let Ok(dec) = crypto::decrypt_secret(data_dir, &enc) {
            if let Ok(parsed) = serde_json::from_str::<Vec<StoredCookie>>(&dec) {
                cookies.extend(parsed);
            }
        }
    }
    if cookies.is_empty() {
        return None;
    }
    Some(BrowserSessionRecord {
        user_agent,
        cookies,
        updated_at,
    })
}

fn save_session_to_sqlite(
    db_path: &Path,
    data_dir: &Path,
    source_key: &str,
    record: &BrowserSessionRecord,
) {
    let Ok(conn) = db::open_db(db_path) else {
        return;
    };
    let _ = conn.execute(
        "DELETE FROM source_browser_sessions WHERE source_key = ?1",
        rusqlite::params![source_key],
    );
    let mut by_host: HashMap<String, Vec<&StoredCookie>> = HashMap::new();
    for c in &record.cookies {
        let host = c.domain.trim_start_matches('.').to_ascii_lowercase();
        let key = if host.is_empty() { "default".to_string() } else { host };
        by_host.entry(key).or_default().push(c);
    }
    let ua = record.user_agent.as_deref().unwrap_or("");
    let now = record
        .updated_at
        .clone()
        .unwrap_or_else(db::now_iso);
    for (host, group) in by_host {
        if let Ok(raw) = serde_json::to_string(&group) {
            if let Ok(enc) = crypto::encrypt_secret(data_dir, &raw) {
                let _ = conn.execute(
                    "INSERT INTO source_browser_sessions (source_key, host, cookies_encrypted, user_agent, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(source_key, host) DO UPDATE SET
                       cookies_encrypted = excluded.cookies_encrypted,
                       user_agent = excluded.user_agent,
                       updated_at = excluded.updated_at",
                    rusqlite::params![source_key, &host, &enc, ua, &now],
                );
            }
        }
    }
}

fn clear_session_in_sqlite(db_path: &Path, source_key: &str) {
    if let Ok(conn) = db::open_db(db_path) {
        let _ = conn.execute(
            "DELETE FROM source_browser_sessions WHERE source_key = ?1",
            rusqlite::params![source_key],
        );
    }
}

fn load_network_ua_from_disk(data_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(data_dir.join("source-network.json")).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    val.get("userAgent")
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
}
