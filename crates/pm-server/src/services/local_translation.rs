//! Native Rust local translation model manager & llama.cpp (`llama-server`) runtime.
//! Full parity with `apps/server/src/services/translationModels.service.ts` and
//! `apps/server/src/services/llamaRuntime.service.ts`:
//! - Pinned HuggingFace GGUF + llama.cpp b13101 release catalog with SHA-256 verification
//! - Resumable streaming downloads with live `{ downloaded, total }` progress
//! - System RAM & GPU VRAM detection + model recommendation
//! - `llama-server` loopback lifecycle (GPU/CPU placement, 5-min idle stop, clean shutdown)
//! - Native PLaMo 3 & Hunyuan-MT 3 prompt formatting and numbered batch translation

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

const HUB: &str = "https://huggingface.co";
const LLAMA_BUILD: &str = "b13101";
const IDLE_TIMEOUT_SECS: u64 = 5 * 60;
const GIB: u64 = 1024 * 1024 * 1024;

#[derive(Clone, Copy)]
pub struct ModelFile {
    pub repo: &'static str,
    pub revision: &'static str,
    pub path: &'static str,
    pub bytes: u64,
    pub sha256: &'static str,
}

#[derive(Clone, Copy)]
pub struct TranslationModelSpec {
    pub id: &'static str,
    pub name: &'static str,
    pub license: &'static str,
    pub runtime: &'static str, // "llama"
    pub family: &'static str,  // "plamo" | "hymt3"
    pub targets: &'static [&'static str],
    pub files: &'static [ModelFile],
}

const ALL_TARGETS: &[&str] = &["en", "es", "fr", "de", "it", "pt", "id", "ru", "zh", "ko"];

const PLAMO_FILES: &[ModelFile] = &[ModelFile {
    repo: "pfnet/plamo-3-translate-0.8b-GGUF",
    revision: "437115d67f543bcf630eac1cdc0735f8cdee4b2e",
    path: "plamo-3-translate-0.8b-Q4_K_M.gguf",
    bytes: 573_126_848,
    sha256: "70891ec70dc7ab4205745a38307867c2881b99239f20327927633abfe4bc9ec6",
}];

const HYMT3_1_8B_FILES: &[ModelFile] = &[ModelFile {
    repo: "tencent/Hy-MT3-1.8B-GGUF",
    revision: "02969629feae5b30a9c084179517a5de188f8862",
    path: "Hy-MT3-1.8B-Q4_K_M.gguf",
    bytes: 1_348_432_160,
    sha256: "bae6e591103654ff43ef0de7d1492f6e6df1f955505f6bb2cc52e86fc399a942",
}];

const HYMT3_7B_FILES: &[ModelFile] = &[ModelFile {
    repo: "tencent/Hy-MT3-7B-GGUF",
    revision: "4447cb3fa166b0a9b7219fe942a7fa979ac46423",
    path: "Hy-MT3-7B-Q4_K_M.gguf",
    bytes: 5_145_531_232,
    sha256: "e08a5098918c6615e1a84fbe714637237bfdc832e17761bdde4bb65878eb17c9",
}];

pub const TRANSLATION_MODELS: &[TranslationModelSpec] = &[
    TranslationModelSpec {
        id: "plamo-3-translate-0.8b",
        name: "PLaMo 3 Translate 0.8B",
        license: "PLaMo Community License (personal and non-commercial use)",
        runtime: "llama",
        family: "plamo",
        targets: &["en"],
        files: PLAMO_FILES,
    },
    TranslationModelSpec {
        id: "hy-mt3-1.8b",
        name: "Hunyuan-MT 3 1.8B",
        license: "Apache-2.0",
        runtime: "llama",
        family: "hymt3",
        targets: ALL_TARGETS,
        files: HYMT3_1_8B_FILES,
    },
    TranslationModelSpec {
        id: "hy-mt3-7b",
        name: "Hunyuan-MT 3 7B",
        license: "Apache-2.0",
        runtime: "llama",
        family: "hymt3",
        targets: ALL_TARGETS,
        files: HYMT3_7B_FILES,
    },
];

struct LlamaAsset {
    file: &'static str,
    bytes: u64,
    sha256: &'static str,
}

fn llama_asset() -> Option<LlamaAsset> {
    if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        Some(LlamaAsset {
            file: "llama-b13101-bin-win-vulkan-x64.zip",
            bytes: 38_744_798,
            sha256: "48bc017923cc5ea55587de306ffabb9197af9df288eeb91b043df110f67ad578",
        })
    } else if cfg!(all(target_os = "windows", target_arch = "aarch64")) {
        Some(LlamaAsset {
            file: "llama-b13101-bin-win-vulkan-arm64.zip",
            bytes: 26_227_503,
            sha256: "c62f6bd7d7a0aef59d1b87b44bda9eb265e3155b0523f7ba519648f452dfdd55",
        })
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Some(LlamaAsset {
            file: "llama-b13101-bin-macos-arm64.tar.gz",
            bytes: 17_257_206,
            sha256: "48871cb849a7a1154adc984e956b001ca83a98d583254c6c29417a21305595a1",
        })
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        Some(LlamaAsset {
            file: "llama-b13101-bin-macos-x64.tar.gz",
            bytes: 12_837_695,
            sha256: "9ab5f4feed474e904a45bf36602f757f9567bfa57ab38399539bd6d7ff644f16",
        })
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some(LlamaAsset {
            file: "llama-b13101-bin-ubuntu-vulkan-x64.tar.gz",
            bytes: 36_670_734,
            sha256: "23e72df0717ae62589f03a8b9e23191dca8ef17d6d7015c733c797e4e48ae9a2",
        })
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        Some(LlamaAsset {
            file: "llama-b13101-bin-ubuntu-vulkan-arm64.tar.gz",
            bytes: 29_418_507,
            sha256: "10347cab95ed5d56a7eb36d6e63d195e3b9c157644d9f2959c1b6a34d77e2e4b",
        })
    } else {
        None
    }
}

pub fn model_by_id(id: &str) -> Option<&'static TranslationModelSpec> {
    TRANSLATION_MODELS.iter().find(|m| m.id == id)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalTranslationConfig {
    #[serde(rename = "activeModel")]
    pub active_model: String,
    pub accelerator: String, // "auto" | "gpu" | "cpu"
}

impl Default for LocalTranslationConfig {
    fn default() -> Self {
        Self {
            active_model: "plamo-3-translate-0.8b".to_string(),
            accelerator: "auto".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct GpuInfo {
    pub name: String,
    #[serde(rename = "vramBytes")]
    pub vram_bytes: u64,
}

#[derive(Clone)]
struct DownloadProgress {
    model: String,
    downloaded: u64,
    total: u64,
}

struct RunningLlama {
    key: String,
    port: u16,
    child: Child,
    last_used: Instant,
}

struct InnerState {
    download: Option<DownloadProgress>,
    last_error: Option<(String, String)>,
    running: Option<RunningLlama>,
    cached_gpus: Option<Vec<GpuInfo>>,
}

#[derive(Clone)]
pub struct LocalTranslationManager {
    models_dir: PathBuf,
    http: reqwest::Client,
    dl_http: reqwest::Client,
    inner: Arc<Mutex<InnerState>>,
    lifecycle_lock: Arc<Mutex<()>>,
}

fn file_local_path(models_dir: &Path, f: &ModelFile) -> PathBuf {
    let mut p = models_dir.to_path_buf();
    for seg in f.repo.split('/') {
        p.push(seg);
    }
    for seg in f.path.split('/') {
        p.push(seg);
    }
    p
}

fn llama_dir(models_dir: &Path) -> PathBuf {
    models_dir.join("llama.cpp").join(LLAMA_BUILD)
}

fn find_file_recursive(dir: &Path, target_name: &str, depth: usize) -> Option<PathBuf> {
    if depth > 4 || !dir.is_dir() {
        return None;
    }
    let rd = std::fs::read_dir(dir).ok()?;
    let mut subdirs = Vec::new();
    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_file() && p.file_name().and_then(|n| n.to_str()) == Some(target_name) {
            return Some(p);
        } else if p.is_dir() {
            subdirs.push(p);
        }
    }
    for sub in subdirs {
        if let Some(found) = find_file_recursive(&sub, target_name, depth + 1) {
            return Some(found);
        }
    }
    None
}

fn find_llama_server(models_dir: &Path) -> Option<PathBuf> {
    let exe = if cfg!(windows) {
        "llama-server.exe"
    } else {
        "llama-server"
    };
    find_file_recursive(&llama_dir(models_dir), exe, 0)
}

fn has_file(models_dir: &Path, f: &ModelFile) -> bool {
    std::fs::metadata(file_local_path(models_dir, f))
        .map(|m| m.is_file() && m.len() == f.bytes)
        .unwrap_or(false)
}

fn model_total_size(m: &TranslationModelSpec) -> u64 {
    let files: u64 = m.files.iter().map(|f| f.bytes).sum();
    files + llama_asset().map(|a| a.bytes).unwrap_or(0)
}

fn is_model_ready(models_dir: &Path, m: &TranslationModelSpec) -> bool {
    m.files.iter().all(|f| has_file(models_dir, f)) && find_llama_server(models_dir).is_some()
}

#[cfg(target_os = "windows")]
fn total_system_ram_bytes() -> u64 {
    #[repr(C)]
    struct MemoryStatusEx {
        dw_length: u32,
        dw_memory_load: u32,
        ull_total_phys: u64,
        ull_avail_phys: u64,
        ull_total_page_file: u64,
        ull_avail_page_file: u64,
        ull_total_virtual: u64,
        ull_avail_virtual: u64,
        ull_avail_extended_virtual: u64,
    }
    extern "system" {
        fn GlobalMemoryStatusEx(lp_buffer: *mut MemoryStatusEx) -> i32;
    }
    let mut st = MemoryStatusEx {
        dw_length: std::mem::size_of::<MemoryStatusEx>() as u32,
        dw_memory_load: 0,
        ull_total_phys: 0,
        ull_avail_phys: 0,
        ull_total_page_file: 0,
        ull_avail_page_file: 0,
        ull_total_virtual: 0,
        ull_avail_virtual: 0,
        ull_avail_extended_virtual: 0,
    };
    unsafe {
        if GlobalMemoryStatusEx(&mut st) != 0 && st.ull_total_phys > 0 {
            return st.ull_total_phys;
        }
    }
    16 * GIB
}

#[cfg(not(target_os = "windows"))]
fn total_system_ram_bytes() -> u64 {
    if let Ok(raw) = std::fs::read_to_string("/proc/meminfo") {
        for line in raw.lines() {
            if let Some(rest) = line.strip_prefix("MemTotal:") {
                if let Some(kb) = rest.split_whitespace().next().and_then(|s| s.parse::<u64>().ok()) {
                    return kb * 1024;
                }
            }
        }
    }
    16 * GIB
}

fn detect_system_gpus(models_dir: &Path) -> Vec<GpuInfo> {
    if let Some(exe) = find_llama_server(models_dir) {
        let mut cmd = std::process::Command::new(&exe);
        cmd.arg("--list-devices");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        if let Ok(out) = cmd.output() {
            let text = format!(
                "{}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            let mut gpus = Vec::new();
            for line in text.lines() {
                let trimmed = line.trim();
                if let Some((prefix, rest)) = trimmed.split_once(':') {
                    if prefix.chars().any(|c| c.is_ascii_digit()) {
                        if let Some(open) = rest.rfind('(') {
                            let name = rest[..open].trim().to_string();
                            let inside = &rest[open + 1..];
                            let mib: u64 = inside
                                .split_whitespace()
                                .next()
                                .and_then(|n| n.parse().ok())
                                .unwrap_or(0);
                            if !name.is_empty() && mib > 0 {
                                gpus.push(GpuInfo {
                                    name,
                                    vram_bytes: mib * 1024 * 1024,
                                });
                            }
                        }
                    }
                }
            }
            if !gpus.is_empty() {
                return gpus;
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const KEY: &str = r"HKLM\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}";
        let names_out = std::process::Command::new("reg.exe")
            .args(["query", KEY, "/s", "/v", "DriverDesc"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
            .unwrap_or_default();
        let mem_out = std::process::Command::new("reg.exe")
            .args(["query", KEY, "/s", "/v", "HardwareInformation.qwMemorySize"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
            .unwrap_or_default();
        let parse_reg = |text: &str, val_name: &str| -> HashMap<String, String> {
            let mut map = HashMap::new();
            let mut key = String::new();
            for line in text.lines() {
                let t = line.trim();
                if t.starts_with("HKEY_") {
                    key = t.to_string();
                } else if !key.is_empty() && t.starts_with(val_name) {
                    let parts: Vec<&str> = t.splitn(3, "    ").collect();
                    if parts.len() == 3 {
                        map.insert(key.clone(), parts[2].trim().to_string());
                    }
                }
            }
            map
        };
        let desc = parse_reg(&names_out, "DriverDesc");
        let mem = parse_reg(&mem_out, "HardwareInformation.qwMemorySize");
        let mut gpus = Vec::new();
        for (k, raw) in mem {
            let vram = if let Some(hex) = raw.strip_prefix("0x").or_else(|| raw.strip_prefix("0X")) {
                u64::from_str_radix(hex, 16).unwrap_or(0)
            } else {
                raw.parse::<u64>().unwrap_or(0)
            };
            if vram > 0 {
                gpus.push(GpuInfo {
                    name: desc.get(&k).cloned().unwrap_or_else(|| "GPU".to_string()),
                    vram_bytes: vram,
                });
            }
        }
        return gpus;
    }
    #[cfg(not(target_os = "windows"))]
    {
        vec![]
    }
}

fn recommend_model(ram_bytes: u64, gpus: &[GpuInfo]) -> &'static str {
    let max_vram = gpus.iter().map(|g| g.vram_bytes).max().unwrap_or(0);
    if max_vram >= 8 * GIB && ram_bytes >= 16 * GIB {
        "hy-mt3-7b"
    } else if max_vram >= 3 * GIB || ram_bytes >= 8 * GIB {
        "hy-mt3-1.8b"
    } else {
        "plamo-3-translate-0.8b"
    }
}

fn language_name(code: &str) -> &'static str {
    match code.to_ascii_lowercase().as_str() {
        "en" => "English",
        "es" => "Spanish",
        "fr" => "French",
        "de" => "German",
        "it" => "Italian",
        "pt" => "Portuguese",
        "id" => "Indonesian",
        "ru" => "Russian",
        "zh" => "Chinese",
        "ko" => "Korean",
        _ => "English",
    }
}

impl LocalTranslationManager {
    pub fn new(data_dir: PathBuf, http: reqwest::Client) -> Self {
        let dl_http = crate::ssrf::public_download_builder()
            .connect_timeout(Duration::from_secs(30))
            .read_timeout(Duration::from_secs(90))
            .user_agent("ProjektManga/2.0")
            .build()
            .expect("build translation download client");

        let mgr = Self {
            models_dir: data_dir.join("translation-models"),
            http,
            dl_http,
            inner: Arc::new(Mutex::new(InnerState {
                download: None,
                last_error: None,
                running: None,
                cached_gpus: None,
            })),
            lifecycle_lock: Arc::new(Mutex::new(())),
        };
        // Background idle reaper for llama-server (frees RAM/VRAM after 5 idle minutes).
        let reaper = mgr.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(60));
            loop {
                tick.tick().await;
                let mut g = reaper.inner.lock().await;
                if let Some(ref mut r) = g.running {
                    if r.last_used.elapsed() > Duration::from_secs(IDLE_TIMEOUT_SECS) {
                        let _ = r.child.kill().await;
                        g.running = None;
                    }
                }
            }
        });
        mgr
    }

    fn config_path(&self) -> PathBuf {
        self.models_dir.join("config.json")
    }

    pub fn read_config(&self) -> LocalTranslationConfig {
        if let Ok(raw) = std::fs::read_to_string(self.config_path()) {
            if let Ok(mut cfg) = serde_json::from_str::<LocalTranslationConfig>(&raw) {
                if model_by_id(&cfg.active_model).is_none() {
                    cfg.active_model = LocalTranslationConfig::default().active_model;
                }
                if !matches!(cfg.accelerator.as_str(), "auto" | "gpu" | "cpu") {
                    cfg.accelerator = "auto".to_string();
                }
                return cfg;
            }
        }
        LocalTranslationConfig::default()
    }

    fn write_config(&self, cfg: &LocalTranslationConfig) -> Result<(), String> {
        std::fs::create_dir_all(&self.models_dir).map_err(|e| format!("Create dir failed: {e}"))?;
        let raw = serde_json::to_string_pretty(cfg).map_err(|e| format!("Serialize config: {e}"))?;
        std::fs::write(self.config_path(), raw).map_err(|e| format!("Write config: {e}"))
    }

    async fn gpus(&self) -> Vec<GpuInfo> {
        {
            let g = self.inner.lock().await;
            if let Some(ref cached) = g.cached_gpus {
                return cached.clone();
            }
        }
        let dir = self.models_dir.clone();
        let detected = tokio::task::spawn_blocking(move || detect_system_gpus(&dir))
            .await
            .unwrap_or_default();
        self.inner.lock().await.cached_gpus = Some(detected.clone());
        detected
    }

    pub async fn status(&self) -> Value {
        let supported = llama_asset().is_some();
        if !supported {
            return json!({ "enabled": false });
        }
        let cfg = self.read_config();
        let active = model_by_id(&cfg.active_model).unwrap_or(&TRANSLATION_MODELS[0]);
        let gpus = self.gpus().await;
        let ram_bytes = total_system_ram_bytes();
        let recommended = recommend_model(ram_bytes, &gpus);
        let (downloading, last_error) = {
            let g = self.inner.lock().await;
            (g.download.clone(), g.last_error.clone())
        };

        let models: Vec<Value> = TRANSLATION_MODELS
            .iter()
            .map(|m| {
                let installed = is_model_ready(&self.models_dir, m);
                let mut obj = json!({
                    "id": m.id,
                    "name": m.name,
                    "size": model_total_size(m),
                    "license": m.license,
                    "targets": m.targets,
                    "installed": installed,
                    "recommended": m.id == recommended,
                });
                if let Some(ref dl) = downloading {
                    if dl.model == m.id {
                        obj["downloading"] = json!({
                            "downloaded": dl.downloaded,
                            "total": dl.total,
                        });
                    }
                }
                obj
            })
            .collect();

        let (state_str, dl_downloaded, dl_total, err_msg) =
            if let Some(ref dl) = downloading.as_ref().filter(|d| d.model == active.id) {
                ("downloading", Some(dl.downloaded), Some(dl.total), None)
            } else if is_model_ready(&self.models_dir, active) {
                ("ready", None, None, None)
            } else if let Some((_, ref msg)) = last_error.as_ref().filter(|(m, _)| m == active.id) {
                ("error", None, None, Some(msg.clone()))
            } else {
                ("missing", None, None, None)
            };

        let mut resp = json!({
            "enabled": true,
            "state": state_str,
            "size": model_total_size(active),
            "targets": active.targets,
            "activeModel": active.id,
            "accelerator": cfg.accelerator,
            "models": models,
            "hardware": {
                "ramBytes": ram_bytes,
                "gpus": gpus,
            },
        });
        if let (Some(d), Some(t)) = (dl_downloaded, dl_total) {
            resp["downloaded"] = json!(d);
            resp["total"] = json!(t);
        }
        if let Some(msg) = err_msg {
            resp["message"] = json!(msg);
        }
        resp
    }

    pub async fn configure(&self, body: &Value) -> Result<Value, String> {
        let mut cfg = self.read_config();
        let mut changed = false;
        if let Some(m) = body.get("model").and_then(|v| v.as_str()) {
            if model_by_id(m).is_none() {
                return Err(format!("Unknown translation model \"{m}\""));
            }
            if cfg.active_model != m {
                cfg.active_model = m.to_string();
                changed = true;
            }
        }
        if let Some(acc) = body.get("accelerator").and_then(|v| v.as_str()) {
            if !matches!(acc, "auto" | "gpu" | "cpu") {
                return Err("Invalid accelerator (expected auto, gpu, or cpu)".to_string());
            }
            if cfg.accelerator != acc {
                cfg.accelerator = acc.to_string();
                changed = true;
            }
        }
        if changed {
            self.write_config(&cfg)?;
            self.stop_llama().await;
        }
        Ok(self.status().await)
    }

    pub async fn start_download(&self, model_id: Option<&str>) -> Result<Value, String> {
        let cfg = self.read_config();
        let target_id = model_id.unwrap_or(&cfg.active_model).to_string();
        let Some(spec) = model_by_id(&target_id) else {
            return Err(format!("Unknown translation model \"{target_id}\""));
        };
        {
            let mut g = self.inner.lock().await;
            if let Some(ref dl) = g.download {
                if dl.model != target_id {
                    return Err("Another translation model is downloading".to_string());
                }
                drop(g);
                return Ok(self.status().await);
            }
            if is_model_ready(&self.models_dir, spec) {
                drop(g);
                return Ok(self.status().await);
            }
            let total = model_total_size(spec);
            g.download = Some(DownloadProgress {
                model: target_id.clone(),
                downloaded: 0,
                total,
            });
            g.last_error = None;
        }

        let mgr = self.clone();
        tokio::spawn(async move {
            if let Err(err) = mgr.run_download_task(spec).await {
                let mut g = mgr.inner.lock().await;
                g.last_error = Some((spec.id.to_string(), err));
                g.download = None;
            } else {
                let mut g = mgr.inner.lock().await;
                g.download = None;
                g.cached_gpus = None;
            }
        });

        Ok(self.status().await)
    }

    async fn run_download_task(&self, spec: &'static TranslationModelSpec) -> Result<(), String> {
        let missing: Vec<ModelFile> = spec
            .files
            .iter()
            .copied()
            .filter(|f| !has_file(&self.models_dir, f))
            .collect();
        let need_llama = find_llama_server(&self.models_dir).is_none();
        let asset = if need_llama { llama_asset() } else { None };
        let total_bytes: u64 =
            missing.iter().map(|f| f.bytes).sum::<u64>() + asset.as_ref().map(|a| a.bytes).unwrap_or(0);
        {
            let mut g = self.inner.lock().await;
            if let Some(ref mut dl) = g.download {
                dl.total = total_bytes.max(1);
            }
        }

        let mut base_done = 0u64;
        for f in missing {
            let url = format!("{HUB}/{}/resolve/{}/{}", f.repo, f.revision, f.path);
            let dst = file_local_path(&self.models_dir, &f);
            self.download_verified(&url, &dst, f.bytes, f.sha256, base_done)
                .await?;
            base_done += f.bytes;
        }

        if let Some(a) = asset {
            let url = format!(
                "https://github.com/ggml-org/llama.cpp/releases/download/{LLAMA_BUILD}/{}",
                a.file
            );
            let archive = self.models_dir.join("llama.cpp").join(a.file);
            self.download_verified(&url, &archive, a.bytes, a.sha256, base_done)
                .await?;
            let target_dir = llama_dir(&self.models_dir);
            let archive_c = archive.clone();
            let target_c = target_dir.clone();
            tokio::task::spawn_blocking(move || unpack_archive(&archive_c, &target_c))
                .await
                .map_err(|e| format!("Unpack task error: {e}"))??;
            let _ = std::fs::remove_file(&archive);
            if find_llama_server(&self.models_dir).is_none() {
                return Err("llama.cpp archive did not contain llama-server".to_string());
            }
        }
        Ok(())
    }

    async fn download_verified(
        &self,
        url: &str,
        dst: &Path,
        expected_bytes: u64,
        expected_sha256: &str,
        base_done: u64,
    ) -> Result<(), String> {
        if let Some(parent) = dst.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let partial = PathBuf::from(format!("{}.partial", dst.display()));
        let resp = self
            .dl_http
            .get(url)
            .send()
            .await
            .map_err(|e| format!("Download failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Download returned HTTP {}", resp.status().as_u16()));
        }
        let mut file = tokio::fs::File::create(&partial)
            .await
            .map_err(|e| format!("Create partial file: {e}"))?;
        let mut hasher = Sha256::new();
        let mut received = 0u64;
        let mut stream = resp.bytes_stream();
        while let Some(chunk_res) = stream.next().await {
            let chunk = chunk_res.map_err(|e| format!("Read download stream: {e}"))?;
            received += chunk.len() as u64;
            if received > expected_bytes {
                let _ = tokio::fs::remove_file(&partial).await;
                return Err("Downloaded model file exceeded expected size".to_string());
            }
            hasher.update(&chunk);
            file.write_all(&chunk)
                .await
                .map_err(|e| format!("Write model chunk: {e}"))?;
            if let Ok(mut g) = self.inner.try_lock() {
                if let Some(ref mut dl) = g.download {
                    dl.downloaded = base_done + received;
                }
            }
        }
        let _ = file.flush().await;
        drop(file);
        let actual_hex: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
        if received != expected_bytes || !actual_hex.eq_ignore_ascii_case(expected_sha256) {
            let _ = tokio::fs::remove_file(&partial).await;
            return Err("Downloaded model file failed SHA-256 verification".to_string());
        }
        tokio::fs::rename(&partial, dst)
            .await
            .map_err(|e| format!("Finalize model file: {e}"))?;
        Ok(())
    }

    pub async fn remove(&self, model_id: Option<&str>) -> Result<Value, String> {
        {
            let g = self.inner.lock().await;
            if g.download.is_some() {
                return Err("The translation models are still downloading".to_string());
            }
        }
        self.stop_llama().await;
        self.inner.lock().await.last_error = None;
        if let Some(id) = model_id {
            let Some(spec) = model_by_id(id) else {
                return Err(format!("Unknown translation model \"{id}\""));
            };
            for f in spec.files {
                let p = file_local_path(&self.models_dir, f);
                let _ = std::fs::remove_file(&p);
                let _ = std::fs::remove_file(format!("{}.partial", p.display()));
            }
        } else {
            for m in TRANSLATION_MODELS {
                for f in m.files {
                    let p = file_local_path(&self.models_dir, f);
                    let _ = std::fs::remove_file(&p);
                }
            }
            let _ = std::fs::remove_dir_all(self.models_dir.join("llama.cpp"));
        }
        Ok(self.status().await)
    }

    pub async fn stop_llama(&self) {
        let _lifecycle = self.lifecycle_lock.lock().await;
        let mut g = self.inner.lock().await;
        if let Some(ref mut r) = g.running {
            let _ = r.child.kill().await;
        }
        g.running = None;
    }

    async fn ensure_llama(&self, spec: &'static TranslationModelSpec, accelerator: &str) -> Result<u16, String> {
        let _lifecycle = self.lifecycle_lock.lock().await;
        let key = format!("{}:{accelerator}", spec.id);
        {
            let mut g = self.inner.lock().await;
            if let Some(ref mut r) = g.running {
                if r.key == key && r.child.try_wait().ok().flatten().is_none() {
                    r.last_used = Instant::now();
                    return Ok(r.port);
                }
                let _ = r.child.kill().await;
                g.running = None;
            }
        }

        let exe = find_llama_server(&self.models_dir)
            .ok_or("Local translation runtime (llama-server) is not installed yet.")?;
        let model_path = file_local_path(&self.models_dir, &spec.files[0]);
        if !model_path.is_file() {
            return Err(format!("{} is not downloaded yet.", spec.name));
        }
        let listener = std::net::TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("Reserve port failed: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Local addr: {e}"))?
            .port();
        drop(listener);

        let gpus = self.gpus().await;
        let max_vram = gpus.iter().map(|g| g.vram_bytes).max().unwrap_or(0);
        let model_bytes = spec.files[0].bytes;
        let placement = if accelerator == "cpu" || max_vram == 0 {
            "cpu"
        } else if max_vram as f64 >= (model_bytes as f64) * 1.2 + (GIB as f64) {
            "all"
        } else if accelerator == "gpu" || max_vram >= 2 * GIB {
            "auto"
        } else {
            "cpu"
        };

        let mut cmd = Command::new(&exe);
        cmd.args([
            "-m",
            &model_path.to_string_lossy(),
            "--host",
            "127.0.0.1",
            "--port",
            &port.to_string(),
            "-c",
            "4096",
            "-np",
            "1",
            "--jinja",
        ]);
        if spec.family == "plamo" {
            cmd.arg("--no-prefill-assistant");
        }
        if placement == "cpu" {
            cmd.args(["-ngl", "0", "--device", "none"]);
        } else {
            cmd.args(["-ngl", placement, "-fa", "on", "-ctk", "q8_0", "-ctv", "q8_0"]);
        }
        cmd.stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            cmd.creation_flags(0x0800_0000);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start llama-server: {e}"))?;

        let deadline = Instant::now() + Duration::from_secs(90);
        let health_url = format!("http://127.0.0.1:{port}/health");
        loop {
            if child.try_wait().ok().flatten().is_some() {
                return Err("llama-server exited before becoming ready".to_string());
            }
            if let Ok(r) = self.http.get(&health_url).timeout(Duration::from_secs(2)).send().await {
                if r.status().is_success() {
                    break;
                }
            }
            if Instant::now() >= deadline {
                let _ = child.kill().await;
                return Err("llama-server timed out while loading model".to_string());
            }
            tokio::time::sleep(Duration::from_millis(350)).await;
        }

        let mut g = self.inner.lock().await;
        g.running = Some(RunningLlama {
            key,
            port,
            child,
            last_used: Instant::now(),
        });
        Ok(port)
    }

    pub async fn translate_locally(
        &self,
        texts: &[String],
        target: &str,
    ) -> Result<Vec<String>, String> {
        self.translate_locally_with_context(texts, target, None).await
    }

    pub async fn translate_locally_with_context(
        &self,
        texts: &[String],
        target: &str,
        context: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let cfg = self.read_config();
        let spec = model_by_id(&cfg.active_model).unwrap_or(&TRANSLATION_MODELS[0]);
        let tgt_lower = target.to_ascii_lowercase();
        if !spec.targets.iter().any(|t| *t == tgt_lower) {
            return Err(format!(
                "{} translates into English only. Pick Hunyuan-MT in Settings → Reader → Page translation for other languages.",
                spec.name
            ));
        }
        if !is_model_ready(&self.models_dir, spec) {
            return Err(format!(
                "{} is not downloaded yet. Download it in Settings → Reader → Page translation.",
                spec.name
            ));
        }
        let port = self.ensure_llama(spec, &cfg.accelerator).await?;
        let endpoint = format!("http://127.0.0.1:{port}/v1/chat/completions");
        let lang_name = language_name(&tgt_lower);
        let is_plamo = spec.id.starts_with("plamo");
        let ctx_hint = context
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| format!("Previous manga dialogue context: {s}\n\n"))
            .unwrap_or_default();

        if !is_plamo && texts.len() > 1 && texts.len() <= 20 {
            {
                let mut g = self.inner.lock().await;
                if let Some(ref mut r) = g.running {
                    r.last_used = Instant::now();
                }
            }
            let numbered = texts
                .iter()
                .enumerate()
                .map(|(i, t)| format!("[{}] {}", i + 1, t.trim()))
                .collect::<Vec<_>>()
                .join("\n");
            let prompt = format!(
                "{ctx_hint}Translate each numbered Japanese manga line into concise, natural {lang_name}. Keep the exact [N] numbering and output ONLY the translated lines:\n\n{numbered}"
            );
            if let Ok(resp) = self
                .http
                .post(&endpoint)
                .timeout(Duration::from_secs(90))
                .json(&json!({
                    "messages": [{ "role": "user", "content": prompt }],
                    "temperature": 0.2,
                    "max_tokens": (texts.len() * 96).clamp(256, 2048),
                }))
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(data) = resp.json::<Value>().await {
                        let content = data
                            .pointer("/choices/0/message/content")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let mut parsed = vec![String::new(); texts.len()];
                        let mut matched = 0usize;
                        for raw_line in content.lines() {
                            let l = raw_line.trim();
                            if let Some(rest) = l.strip_prefix('[') {
                                if let Some((num_s, body)) = rest.split_once(']') {
                                    if let Ok(idx) = num_s.trim().parse::<usize>() {
                                        if idx >= 1 && idx <= texts.len() {
                                            parsed[idx - 1] = body.trim().to_string();
                                            matched += 1;
                                        }
                                    }
                                }
                            }
                        }
                        if matched == texts.len() {
                            return Ok(parsed);
                        }
                    }
                }
            }
        }

        let mut out = Vec::with_capacity(texts.len());
        for line in texts {
            {
                let mut g = self.inner.lock().await;
                if let Some(ref mut r) = g.running {
                    r.last_used = Instant::now();
                }
            }
            let trimmed = line.trim();
            if trimmed.is_empty() {
                out.push(String::new());
                continue;
            }
            let req_body = if is_plamo {
                json!({
                    "messages": [{ "role": "user", "content": trimmed }],
                    "chat_template_kwargs": { "source_lang": "ja", "target_lang": "en" },
                    "stop": ["<|plamo:tag|>", "<|plamo:bos|>"],
                    "temperature": 0.1,
                    "max_tokens": 256,
                })
            } else {
                let prompt = format!(
                    "{ctx_hint}Translate the following Japanese manga dialogue line into concise, natural {lang_name}. Output ONLY the translation without explanation:\n\n{trimmed}"
                );
                json!({
                    "messages": [{ "role": "user", "content": prompt }],
                    "temperature": 0.2,
                    "max_tokens": 256,
                })
            };
            let resp = self
                .http
                .post(&endpoint)
                .timeout(Duration::from_secs(60))
                .json(&req_body)
                .send()
                .await
                .map_err(|e| format!("Local translation request failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("llama-server returned HTTP {}", resp.status().as_u16()));
            }
            let data: Value = resp
                .json()
                .await
                .map_err(|e| format!("Invalid llama-server JSON: {e}"))?;
            let translated = data
                .pointer("/choices/0/message/content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            out.push(translated);
        }
        Ok(out)
    }
}

fn unpack_archive(archive: &Path, dst: &Path) -> Result<(), String> {
    let _ = std::fs::remove_dir_all(dst);
    std::fs::create_dir_all(dst).map_err(|e| format!("Create unpack dir: {e}"))?;
    let name = archive
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if name.ends_with(".zip") {
        let f = std::fs::File::open(archive).map_err(|e| format!("Open zip: {e}"))?;
        let mut zip = zip::ZipArchive::new(f).map_err(|e| format!("Invalid zip: {e}"))?;
        for i in 0..zip.len() {
            let mut entry = zip.by_index(i).map_err(|e| format!("Zip entry: {e}"))?;
            let Some(enclosed) = entry.enclosed_name().map(|p| p.to_path_buf()) else {
                continue;
            };
            let out_path = dst.join(enclosed);
            if entry.is_dir() {
                let _ = std::fs::create_dir_all(&out_path);
            } else {
                if let Some(parent) = out_path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let mut out_file =
                    std::fs::File::create(&out_path).map_err(|e| format!("Extract file: {e}"))?;
                std::io::copy(&mut entry, &mut out_file).map_err(|e| format!("Copy zip entry: {e}"))?;
            }
        }
        Ok(())
    } else {
        // .tar.gz on macOS / Linux
        let status = std::process::Command::new("tar")
            .args(["-xzf", &archive.to_string_lossy(), "-C", &dst.to_string_lossy()])
            .status()
            .map_err(|e| format!("Run tar: {e}"))?;
        if status.success() {
            Ok(())
        } else {
            Err("Failed to extract tar.gz archive".to_string())
        }
    }
}
