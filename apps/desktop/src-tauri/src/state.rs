//! Desktop shell state, OS single-instance lock, graceful shutdown, and storage directory resolution.

use crate::app_lock::AppLockManager;
use crate::commands::desktop::is_archive_or_folder_path;
use crate::prefs::{save_prefs, DesktopPrefs, LogBuffer};
use crate::updater::DesktopUpdater;
use pm_server::ServerHandle;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
pub(crate) const PREFERRED_PORT: u16 = 42100;

pub(crate) struct ShellState {
    pub(crate) _rt: tokio::runtime::Runtime,
    /// Desktop shell root (`%APPDATA%\@projekt-manga\desktop`) storing desktop-prefs.json,
    /// single-instance metadata, lock PIN, and updater state.
    pub(crate) prefs_dir: PathBuf,
    /// Active data directory for the embedded server (SQLite DB, extensions, thumbnails,
    /// engines, archives, ui-settings.json). Shared with Web by default.
    pub(crate) data_dir: PathBuf,
    pub(crate) shared_data_dir: PathBuf,
    pub(crate) separate_data_dir: PathBuf,
    pub(crate) active_shared: bool,
    pub(crate) env_overridden: bool,
    pub(crate) db_path: PathBuf,
    pub(crate) port: u16,
    pub(crate) server: ServerHandle,
    pub(crate) prefs: Arc<Mutex<DesktopPrefs>>,
    pub(crate) quitting: AtomicBool,
    pub(crate) lock: Arc<AppLockManager>,
    pub(crate) updater: DesktopUpdater,
    pub(crate) logs: LogBuffer,
    pub(crate) tray_available: bool,
    pub(crate) instance_guard: Mutex<Option<SingleInstanceGuard>>,
    pub(crate) pending_open: Mutex<std::collections::VecDeque<PathBuf>>,
    pub(crate) allowed_drops: Mutex<HashSet<PathBuf>>,
    pub(crate) last_bounds_save: Mutex<Option<Instant>>,
}

pub(crate) struct SingleInstanceGuard {
    #[cfg(target_os = "windows")]
    handle: isize,
    #[cfg(not(target_os = "windows"))]
    _file: std::fs::File,
}

#[cfg(target_os = "windows")]
unsafe impl Send for SingleInstanceGuard {}
#[cfg(target_os = "windows")]
unsafe impl Sync for SingleInstanceGuard {}

impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        #[cfg(target_os = "windows")]
        {
            #[link(name = "kernel32")]
            extern "system" {
                fn CloseHandle(h: isize) -> i32;
            }
            if self.handle != 0 {
                unsafe {
                    let _ = CloseHandle(self.handle);
                }
            }
        }
    }
}

/// Acquires an OS-level single-instance lock scoped to `prefs_dir`.
/// Returns `Ok(Some(guard))` if this process is the primary instance, or `Ok(None)` if another
/// instance already holds the lock.
pub(crate) fn acquire_single_instance_lock(prefs_dir: &Path) -> Option<SingleInstanceGuard> {
    #[cfg(target_os = "windows")]
    {
        const ERROR_ALREADY_EXISTS: u32 = 183;
        #[link(name = "kernel32")]
        extern "system" {
            fn CreateMutexW(
                attrs: *mut std::ffi::c_void,
                initial_owner: i32,
                name: *const u16,
            ) -> isize;
            fn GetLastError() -> u32;
            fn CloseHandle(h: isize) -> i32;
        }
        let digest = Sha256::digest(prefs_dir.to_string_lossy().to_ascii_lowercase().as_bytes());
        let suffix: String = digest.iter().take(12).map(|b| format!("{b:02x}")).collect();
        let name: Vec<u16> = format!("Local\\ProjektManga_{suffix}\0")
            .encode_utf16()
            .collect();
        unsafe {
            let handle = CreateMutexW(std::ptr::null_mut(), 1, name.as_ptr());
            if handle == 0 {
                return None;
            }
            if GetLastError() == ERROR_ALREADY_EXISTS {
                let _ = CloseHandle(handle);
                return None;
            }
            Some(SingleInstanceGuard { handle })
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        use std::os::unix::io::AsRawFd;
        const LOCK_EX: i32 = 2;
        const LOCK_NB: i32 = 4;
        extern "C" {
            fn flock(fd: i32, operation: i32) -> i32;
        }
        let _ = std::fs::create_dir_all(prefs_dir);
        let lock_path = prefs_dir.join("desktop-instance.lock");
        let file = std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(lock_path)
            .ok()?;
        let rc = unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) };
        if rc != 0 {
            return None;
        }
        Some(SingleInstanceGuard { _file: file })
    }
}

impl ShellState {
    pub(crate) fn flush_prefs(&self) {
        let p = self.prefs.lock().unwrap_or_else(|e| e.into_inner()).clone();
        save_prefs(&self.prefs_dir, &p);
    }

    pub(crate) async fn shutdown_children_async(&self) {
        self.flush_prefs();
        let _ = std::fs::remove_file(self.prefs_dir.join("desktop-instance.json"));
        let engines = self.server.engines.clone();
        let sandbox = self.server.sandbox.clone();
        let local_tr = self.server.local_translation.clone();
        let _ = tokio::time::timeout(Duration::from_secs(4), async {
            tokio::join!(
                engines.shutdown_all(),
                sandbox.shutdown_all(),
                local_tr.stop_llama(),
            );
        })
        .await;
    }

    pub(crate) fn shutdown_children(&self) {
        self.flush_prefs();
        let _ = std::fs::remove_file(self.prefs_dir.join("desktop-instance.json"));
        let engines = self.server.engines.clone();
        let sandbox = self.server.sandbox.clone();
        let local_tr = self.server.local_translation.clone();
        self._rt.block_on(async move {
            let _ = tokio::time::timeout(Duration::from_secs(4), async {
                tokio::join!(
                    engines.shutdown_all(),
                    sandbox.shutdown_all(),
                    local_tr.stop_llama(),
                );
            })
            .await;
        });
    }

    pub(crate) fn shutdown_and_exit(&self, app: &AppHandle) {
        if self.quitting.swap(true, Ordering::SeqCst) {
            return;
        }
        self.shutdown_children();
        self.updater.maybe_install_on_quit_blocking(&self._rt);
        app.exit(0);
    }

    pub(crate) async fn shutdown_and_exit_async(&self, app: &AppHandle) {
        if self.quitting.swap(true, Ordering::SeqCst) {
            return;
        }
        self.shutdown_children_async().await;
        self.updater.maybe_install_on_quit().await;
        app.exit(0);
    }

    pub(crate) fn relaunch(&self, app: &AppHandle) -> Result<(), String> {
        let exe = std::env::current_exe().map_err(|e| format!("Could not resolve executable: {e}"))?;
        let args: Vec<String> = std::env::args().skip(1).collect();
        if self.quitting.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        self.shutdown_children();
        // Release the OS single-instance lock BEFORE spawning the replacement process so it
        // never sees ERROR_ALREADY_EXISTS and self-terminates.
        *self.instance_guard.lock().unwrap_or_else(|e| e.into_inner()) = None;
        std::process::Command::new(&exe)
            .args(&args)
            .spawn()
            .map_err(|e| format!("Could not relaunch app: {e}"))?;
        app.exit(0);
        Ok(())
    }
}

pub(crate) fn write_instance_file(data_dir: &Path, server: &ServerHandle) -> std::io::Result<()> {
    use std::io::Write;

    std::fs::create_dir_all(data_dir)?;
    let target = data_dir.join("desktop-instance.json");
    let staged = data_dir.join(format!("desktop-instance-{}.tmp", pm_server::db::new_id()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut file = options.open(&staged)?;
        write!(file, "{}", json!({
            "pid": std::process::id(),
            "port": server.port,
            "token": server.activate_token,
        }))?;
        drop(file);
        std::fs::rename(&staged, &target)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&staged);
    }
    result
}

pub(crate) fn try_activate_existing_instance(
    rt: &tokio::runtime::Runtime,
    data_dir: &Path,
    archive_arg: Option<&Path>,
) -> bool {
    let lock_path = data_dir.join("desktop-instance.json");
    let Ok(raw) = std::fs::read_to_string(&lock_path) else {
        return false;
    };
    let Ok(v) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    let Some(port) = v.get("port").and_then(|n| n.as_u64()).map(|n| n as u16) else {
        return false;
    };
    let Some(token) = v.get("token").and_then(|s| s.as_str()).map(ToString::to_string) else {
        return false;
    };
    let archive_str = archive_arg.map(|p| p.to_string_lossy().to_string());
    rt.block_on(async move {
        let Ok(client) = reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_millis(800))
            .build()
        else {
            return false;
        };
        let url = format!("http://127.0.0.1:{port}/api/desktop/activate");
        client
            .post(&url)
            .json(&json!({ "token": token, "archivePath": archive_str }))
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedStorageDirs {
    pub(crate) prefs_dir: PathBuf,
    pub(crate) shared_dir: PathBuf,
    pub(crate) separate_dir: PathBuf,
    pub(crate) active_dir: PathBuf,
    pub(crate) active_shared: bool,
    pub(crate) env_overridden: bool,
}

pub(crate) fn default_desktop_root_dir() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("@projekt-manga")
        .join("desktop")
}

pub(crate) fn find_electron_root(prefs_dir: &Path, isolated_override: bool) -> Option<PathBuf> {
    let mut candidates = vec![prefs_dir.to_path_buf()];
    if !isolated_override && !cfg!(debug_assertions) {
        if let Some(root) = dirs::config_dir() {
            candidates.extend([root.join("Projekt Manga"), root.join("projekt-manga")]);
        }
    }
    candidates.into_iter().find(|root| {
        root.join("local-anonymous.db").exists()
            || root.join("app-lock.json").exists()
            || std::fs::read_dir(root).is_ok_and(|mut entries| entries.any(|entry| {
                entry.is_ok_and(|entry| {
                    let name = entry.file_name();
                    let name = name.to_string_lossy();
                    name.starts_with("local-user-") && name.ends_with(".db")
                })
            }))
            || (root != prefs_dir
                && (root.join("projektmanga.db").is_file() || root.join("local-archives").is_dir()))
            || pm_server::legacy_profile::has_prisma_database(root)
    })
}

pub(crate) fn startup_error(message: String) -> std::io::Error {
    eprintln!("{message}");
    let headless = std::env::args().any(|a| a == "--hidden")
        || std::env::var_os("CI").is_some_and(|v| !v.is_empty());
    if !headless {
        rfd::MessageDialog::new()
            .set_title("Projekt Manga could not start")
            .set_description(&message)
            .set_level(rfd::MessageLevel::Error)
            .show();
    }
    std::io::Error::other(message)
}

#[cfg(target_os = "windows")]
pub(crate) fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
    let s = path.to_string_lossy();
    if s.starts_with(r"\\?\UNC\") || s.starts_with(r"\\?\unc\") {
        return path;
    }
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(stripped);
    }
    path
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
    path
}

pub(crate) fn detect_dev_server_data_dir() -> Option<PathBuf> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let server_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../server");
    if !server_dir.join("package.json").is_file() {
        return None;
    }
    let data_dir = server_dir.join("data");
    let resolved = std::fs::canonicalize(&data_dir).unwrap_or_else(|_| {
        std::fs::canonicalize(&server_dir)
            .map(|p| p.join("data"))
            .unwrap_or(data_dir)
    });
    Some(strip_windows_verbatim(resolved))
}

pub(crate) fn resolve_storage_dirs_for(
    env_override: Option<&str>,
    desktop_root: PathBuf,
    dev_server_data_dir: Option<PathBuf>,
    share_data_with_web: bool,
) -> ResolvedStorageDirs {
    if let Some(raw) = env_override.map(str::trim).filter(|s| !s.is_empty()) {
        let dir = PathBuf::from(raw);
        return ResolvedStorageDirs {
            prefs_dir: dir.clone(),
            shared_dir: dir.clone(),
            separate_dir: dir.join("isolated"),
            active_dir: dir,
            active_shared: true,
            env_overridden: true,
        };
    }

    let (shared_dir, separate_dir) = if let Some(dev_shared) = dev_server_data_dir {
        (dev_shared, desktop_root.clone())
    } else {
        (desktop_root.clone(), desktop_root.join("isolated"))
    };

    let active_dir = if share_data_with_web {
        shared_dir.clone()
    } else {
        separate_dir.clone()
    };

    ResolvedStorageDirs {
        prefs_dir: desktop_root,
        shared_dir,
        separate_dir,
        active_dir,
        active_shared: share_data_with_web,
        env_overridden: false,
    }
}

pub(crate) fn resolve_desktop_prefs_dir() -> PathBuf {
    if let Ok(override_dir) = std::env::var("PROJEKT_MANGA_DATA_DIR") {
        if !override_dir.trim().is_empty() {
            return PathBuf::from(override_dir);
        }
    }
    default_desktop_root_dir()
}

pub(crate) fn resolve_web_spa_dir(app: &AppHandle) -> Result<PathBuf, std::io::Error> {
    if let Ok(override_dir) = std::env::var("PROJEKT_MANGA_WEB_DIR") {
        let p = PathBuf::from(override_dir);
        return require_spa_index(p);
    }
    if let Ok(res_dir) = app.path().resource_dir() {
        let packaged = res_dir.join("web-spa");
        if packaged.join("index.html").is_file() || !cfg!(debug_assertions) {
            return require_spa_index(packaged);
        }
    }
    if cfg!(debug_assertions) {
        return require_spa_index(
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../web/dist-spa"),
        );
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::NotFound,
        "The desktop resource directory is unavailable. Reinstall Projekt Manga.",
    ))
}

pub(crate) fn require_spa_index(dir: PathBuf) -> Result<PathBuf, std::io::Error> {
    if dir.join("index.html").is_file() {
        return Ok(dir);
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::NotFound,
        format!("The desktop frontend is missing from {}. Reinstall Projekt Manga or rebuild the desktop assets.", dir.display()),
    ))
}

pub(crate) fn resolve_sandbox_bin(app: &AppHandle) -> PathBuf {
    let bin_name = if cfg!(windows) {
        "pm-sandbox.exe"
    } else {
        "pm-sandbox"
    };

    if let Ok(override_bin) = std::env::var("PROJEKT_MANGA_SANDBOX_BIN") {
        let p = PathBuf::from(override_bin);
        if p.is_file() {
            return p;
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sibling = dir.join(bin_name);
            if sibling.is_file() {
                return sibling;
            }
        }
    }
    if let Ok(res_dir) = app.path().resource_dir() {
        let packaged = res_dir.join(bin_name);
        if packaged.is_file() {
            return packaged;
        }
    }
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let release_candidate = manifest_dir.join("../../../target/release").join(bin_name);
    if release_candidate.is_file() {
        return release_candidate;
    }
    let debug_candidate = manifest_dir.join("../../../target/debug").join(bin_name);
    if debug_candidate.is_file() {
        return debug_candidate;
    }
    PathBuf::from(bin_name)
}

pub(crate) fn find_cli_archive_args() -> Vec<PathBuf> {
    let mut out = Vec::new();
    for arg in std::env::args().skip(1) {
        if arg.starts_with('-') {
            continue;
        }
        let p = PathBuf::from(&arg);
        if p.exists() && is_archive_or_folder_path(&p) {
            out.push(p);
            if out.len() >= 10 {
                break;
            }
        }
    }
    out
}

pub(crate) fn count_source_bundles_recursive(dir: &Path, depth: usize) -> usize {
    if depth > 4 {
        return 0;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0usize;
    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_file() {
            if p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("js")) {
                total += 1;
            }
        } else if p.is_dir() {
            total += count_source_bundles_recursive(&p, depth + 1);
        }
    }
    total
}

