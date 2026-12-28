#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_lock;
mod archives;
mod notifications;
mod prefs;
mod source_browser;
mod updater;

use app_lock::AppLockManager;
use base64::Engine;
use pm_server::{bind_server_with_handle, ServerConfig, ServerHandle, DESKTOP_COOKIE};
use prefs::{
    apply_os_autostart, load_prefs, query_os_autostart, restorable_bounds, save_prefs,
    DesktopPrefs, LogBuffer, WindowBounds,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    window::{ProgressBarState, ProgressBarStatus},
    AppHandle, Emitter, Manager, State, WebviewUrl,
    WebviewWindowBuilder, WindowEvent,
};
use updater::DesktopUpdater;
use url::Url;

const PREFERRED_PORT: u16 = 42100;

pub(crate) struct ShellState {
    _rt: tokio::runtime::Runtime,
    /// Desktop shell root (`%APPDATA%\@projekt-manga\desktop`) storing desktop-prefs.json,
    /// single-instance metadata, lock PIN, and updater state.
    prefs_dir: PathBuf,
    /// Active data directory for the embedded server (SQLite DB, extensions, thumbnails,
    /// engines, archives, ui-settings.json). Shared with Web by default.
    data_dir: PathBuf,
    shared_data_dir: PathBuf,
    separate_data_dir: PathBuf,
    active_shared: bool,
    env_overridden: bool,
    db_path: PathBuf,
    port: u16,
    server: ServerHandle,
    prefs: Arc<Mutex<DesktopPrefs>>,
    quitting: AtomicBool,
    pub(crate) lock: Arc<AppLockManager>,
    updater: DesktopUpdater,
    logs: LogBuffer,
    tray_available: bool,
    instance_guard: Mutex<Option<SingleInstanceGuard>>,
    pending_open: Mutex<std::collections::VecDeque<PathBuf>>,
    allowed_drops: Mutex<HashSet<PathBuf>>,
    last_bounds_save: Mutex<Option<Instant>>,
}

struct SingleInstanceGuard {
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
fn acquire_single_instance_lock(prefs_dir: &Path) -> Option<SingleInstanceGuard> {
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
    fn flush_prefs(&self) {
        let p = self.prefs.lock().unwrap_or_else(|e| e.into_inner()).clone();
        save_prefs(&self.prefs_dir, &p);
    }

    async fn shutdown_children_async(&self) {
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

    fn shutdown_children(&self) {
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

fn is_allowed_external_url(url_str: &str) -> Option<Url> {
    let parsed = Url::parse(url_str).ok()?;
    match parsed.scheme() {
        "http" | "https" | "mailto" => Some(parsed),
        _ => None,
    }
}

fn check_rate_limit(timestamps: &mut VecDeque<Instant>, now: Instant, limit: usize, window: Duration) -> bool {
    while timestamps
        .front()
        .is_some_and(|t| now.duration_since(*t) >= window)
    {
        timestamps.pop_front();
    }
    if timestamps.len() >= limit {
        return false;
    }
    timestamps.push_back(now);
    true
}

fn open_external_url(url_str: &str) {
    static OPEN_TIMES: OnceLock<Mutex<VecDeque<Instant>>> = OnceLock::new();
    let Some(parsed) = is_allowed_external_url(url_str) else {
        return;
    };
    let limiter = OPEN_TIMES.get_or_init(|| Mutex::new(VecDeque::new()));
    {
        let mut guard = limiter.lock().unwrap();
        if !check_rate_limit(&mut guard, Instant::now(), 5, Duration::from_secs(10)) {
            return;
        }
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", parsed.as_str()])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(mut child) = std::process::Command::new("open").arg(parsed.as_str()).spawn() {
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(mut child) = std::process::Command::new("xdg-open").arg(parsed.as_str()).spawn() {
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        }
    }
}

fn open_secondary_app_window(app: &AppHandle, target_url: Url, port: u16) {
    let Some(state) = app.try_state::<ShellState>() else {
        return;
    };
    if state.lock.is_locked() {
        return;
    }
    let aux_count = app
        .webview_windows()
        .keys()
        .filter(|k| k.starts_with("aux-"))
        .count();
    if aux_count >= 8 {
        return;
    }
    let webview_token = state.server.webview_token.clone();
    let capture_hidden = state.prefs.lock().unwrap_or_else(|e| e.into_inner()).capture_hidden;
    let label = format!("aux-{}", &pm_server::db::new_id()[..8]);
    let bridge_init = build_bridge_init_script(port);
    let app_for_nav = app.clone();
    let app_for_new = app.clone();
    let blank = Url::parse("about:blank").expect("valid blank URL");
    if let Ok(win) = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(blank))
        .title("Projekt Manga")
        .inner_size(1160.0, 800.0)
        .min_inner_size(800.0, 560.0)
        .content_protected(capture_hidden)
        .initialization_script(&bridge_init)
        .on_navigation(move |nav_url| {
            let host = nav_url.host_str().unwrap_or("");
            let is_self = nav_url.scheme() == "http"
                && host == "127.0.0.1"
                && nav_url.port() == Some(port);
            if is_self {
                return true;
            }
            if nav_url.scheme() == "https" && is_allowed_oauth_host(host) {
                schedule_oauth_popup(&app_for_nav, nav_url.clone(), port);
                return false;
            }
            if is_allowed_external_url(nav_url.as_str()).is_some() {
                open_external_url(nav_url.as_str());
            }
            false
        })
        .on_new_window(move |new_url, _| {
            let host = new_url.host_str().unwrap_or("");
            if new_url.scheme() == "http" && host == "127.0.0.1" && new_url.port() == Some(port) {
                schedule_secondary_app_window(&app_for_new, new_url, port);
            } else if new_url.scheme() == "https" && is_allowed_oauth_host(host) {
                schedule_oauth_popup(&app_for_new, new_url, port);
            } else if is_allowed_external_url(new_url.as_str()).is_some() {
                open_external_url(new_url.as_str());
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .build()
    {
        if let Ok(cookie) = tauri::webview::Cookie::parse(format!(
            "{DESKTOP_COOKIE}={webview_token}; Domain=127.0.0.1; Path=/; HttpOnly; SameSite=Strict"
        )) {
            let _ = win.set_cookie(cookie);
        }
        let _ = win.navigate(target_url);
    }
}

/// Defers secondary window creation off WebView2's synchronous `on_new_window` COM callback
/// to prevent re-entrant controller creation deadlocks (blank white windows on Windows).
fn schedule_secondary_app_window(app: &AppHandle, target_url: Url, port: u16) {
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let app_for_main = app_handle.clone();
        let _ = app_handle.run_on_main_thread(move || {
            open_secondary_app_window(&app_for_main, target_url, port);
        });
    });
}

/// Defers OAuth popup creation off WebView2's synchronous `on_navigation` / `on_new_window`
/// callback so `CreateCoreWebView2Controller` never deadlocks on a white screen.
fn schedule_oauth_popup(app: &AppHandle, oauth_url: Url, port: u16) {
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let app_for_main = app_handle.clone();
        let _ = app_handle.run_on_main_thread(move || {
            open_oauth_popup(&app_for_main, oauth_url, port);
        });
    });
}

/// Extracts the `#sync?...` hash payload from a tracker OAuth callback redirect URL,
/// supporting both `/settings#sync?tracker_connected=...` and `/settings?tracker_connected=...#sync`.
fn oauth_redirect_hash(nav_url: &Url) -> Option<String> {
    let frag = nav_url.fragment().unwrap_or("");
    if frag.contains('?') {
        return Some(format!("#{frag}"));
    }
    if let Some(q) = nav_url.query().filter(|s| !s.is_empty()) {
        let section = if frag.is_empty() { "sync" } else { frag };
        return Some(format!("#{section}?{q}"));
    }
    if !frag.is_empty() {
        return Some(format!("#{frag}"));
    }
    None
}

fn forward_oauth_hash_to_main(app: &AppHandle, hash: String) {
    let app_handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(main_win) = app_handle.get_webview_window("main") {
            if let Ok(escaped) = serde_json::to_string(&hash) {
                // Force `hashchange` even if the previous hash happened to match.
                let _ = main_win.eval(&format!(
                    "(() => {{ const next = {escaped}; if (window.location.hash === next) {{ window.dispatchEvent(new HashChangeEvent('hashchange')); }} else {{ window.location.hash = next; }} }})()"
                ));
            }
            let _ = main_win.show();
            let _ = main_win.unminimize();
            let _ = main_win.set_focus();
        }
    });
}

fn open_oauth_popup(app: &AppHandle, oauth_url: Url, port: u16) {
    let Some(state) = app.try_state::<ShellState>() else {
        return;
    };
    if state.lock.is_locked() {
        return;
    }
    if let Some(existing) = app.get_webview_window("oauth-popup") {
        let _ = existing.navigate(oauth_url);
        let _ = existing.show();
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        return;
    }
    let capture_hidden = state.prefs.lock().unwrap_or_else(|e| e.into_inner()).capture_hidden;
    let profile_dir = state.prefs_dir.join("oauth-popup-profile");
    let _ = std::fs::create_dir_all(&profile_dir);
    let completed = Arc::new(AtomicBool::new(false));
    let completed_for_nav = Arc::clone(&completed);
    let completed_for_close = Arc::clone(&completed);
    let app_for_nav = app.clone();
    let app_for_close = app.clone();
    // Isolated OAuth popup: NO desktop bridge init script and separate WebView profile.
    if let Ok(win) = WebviewWindowBuilder::new(app, "oauth-popup", WebviewUrl::External(oauth_url))
        .title("Connect Tracker")
        .data_directory(profile_dir)
        .inner_size(640.0, 760.0)
        .content_protected(capture_hidden)
        .on_navigation(move |nav_url| {
            // WebView2 emits an initial `about:blank` navigation when initializing a window.
            if nav_url.as_str() == "about:blank" {
                return true;
            }
            let host = nav_url.host_str().unwrap_or("");
            let is_local = nav_url.scheme() == "http"
                && (host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost"))
                && nav_url.port() == Some(port);
            if is_local {
                // Allow the `/api/trackers/.../callback` hit so pm-server finishes token exchange,
                // then once redirected to `/settings#sync?...`, forward the hash to main and close.
                if nav_url.path().starts_with("/api/trackers/")
                    && nav_url.path().ends_with("/callback")
                {
                    return true;
                }
                completed_for_nav.store(true, Ordering::Release);
                if let Some(hash) = oauth_redirect_hash(nav_url) {
                    forward_oauth_hash_to_main(&app_for_nav, hash);
                }
                // Defer closing off WebView2's `NavigationStarting` stack to avoid COM teardown hangs.
                let app_close = app_for_nav.clone();
                tauri::async_runtime::spawn(async move {
                    let app_inner = app_close.clone();
                    let _ = app_close.run_on_main_thread(move || {
                        if let Some(popup) = app_inner.get_webview_window("oauth-popup") {
                            let _ = popup.close();
                        }
                    });
                });
                return false;
            }
            nav_url.scheme() == "https"
        })
        .on_new_window(|new_url, _| {
            // Allow HTTPS sub-popups (e.g. Google/Discord/CAPTCHA sign-in inside tracker OAuth).
            if new_url.scheme() == "https" {
                tauri::webview::NewWindowResponse::Allow
            } else {
                tauri::webview::NewWindowResponse::Deny
            }
        })
        .build()
    {
        win.on_window_event(move |event| {
            if matches!(event, WindowEvent::Destroyed)
                && !completed_for_close.swap(true, Ordering::AcqRel)
            {
                forward_oauth_hash_to_main(
                    &app_for_close,
                    "#sync?tracker_error=Authorization+was+cancelled".to_string(),
                );
            }
        });
        let _ = win.set_focus();
    }
}

fn is_allowed_oauth_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    [
        "anilist.co",
        "myanimelist.net",
        "shikimori.one",
        "bgm.tv",
    ]
    .iter()
    .any(|h| lower == *h || lower.ends_with(&format!(".{h}")))
}

fn write_instance_file(data_dir: &Path, server: &ServerHandle) -> std::io::Result<()> {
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

fn try_activate_existing_instance(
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
struct ResolvedStorageDirs {
    prefs_dir: PathBuf,
    shared_dir: PathBuf,
    separate_dir: PathBuf,
    active_dir: PathBuf,
    active_shared: bool,
    env_overridden: bool,
}

fn default_desktop_root_dir() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("@projekt-manga")
        .join("desktop")
}

fn find_electron_root(prefs_dir: &Path, isolated_override: bool) -> Option<PathBuf> {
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

fn startup_error(message: String) -> std::io::Error {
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
fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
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
fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
    path
}

fn detect_dev_server_data_dir() -> Option<PathBuf> {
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

fn resolve_storage_dirs_for(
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

fn resolve_desktop_prefs_dir() -> PathBuf {
    if let Ok(override_dir) = std::env::var("PROJEKT_MANGA_DATA_DIR") {
        if !override_dir.trim().is_empty() {
            return PathBuf::from(override_dir);
        }
    }
    default_desktop_root_dir()
}

fn resolve_web_spa_dir(app: &AppHandle) -> Result<PathBuf, std::io::Error> {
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

fn require_spa_index(dir: PathBuf) -> Result<PathBuf, std::io::Error> {
    if dir.join("index.html").is_file() {
        return Ok(dir);
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::NotFound,
        format!("The desktop frontend is missing from {}. Reinstall Projekt Manga or rebuild the desktop assets.", dir.display()),
    ))
}

fn resolve_sandbox_bin(app: &AppHandle) -> PathBuf {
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

fn find_cli_archive_args() -> Vec<PathBuf> {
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

fn count_source_bundles_recursive(dir: &Path, depth: usize) -> usize {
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

// ─── Tauri IPC Commands (100% `window.desktop.*` parity) ─────────────────────

#[tauri::command]
fn get_runtime_info(state: State<'_, ShellState>) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    json!({
        "shell": "tauri-2",
        "backend": "rust-axum",
        "version": env!("CARGO_PKG_VERSION"),
        "port": state.port,
    })
}

#[tauri::command]
fn desktop_init_get_state(state: State<'_, ShellState>) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    json!({
        "success": true,
        "data": {
            "apiStatus": "ready",
            "apiStartedAt": null,
            "seedStatus": "done",
            "hadLocalData": state.db_path.exists(),
            "seededManga": 0,
        }
    })
}

/// Exact port of Electron's `openable-folder.ts`: only opens canonical local directories,
/// rejecting relative paths, UNC network shares, and executable/non-directory files.
fn resolve_openable_folder(raw: &str) -> Result<PathBuf, String> {
    let mut trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("Path must be a non-empty string".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        if trimmed.starts_with(r"\\?\UNC\") || trimmed.starts_with(r"\\?\unc\") {
            return Err("Network paths cannot be opened from the app".to_string());
        }
        if let Some(local) = trimmed.strip_prefix(r"\\?\") {
            trimmed = local;
        }
    }
    if trimmed.starts_with(r"\\") || trimmed.starts_with("//") {
        return Err("Network paths cannot be opened from the app".to_string());
    }
    let p = Path::new(trimmed);
    if !p.is_absolute() {
        return Err("Path must be an absolute local folder path".to_string());
    }
    let canonical = std::fs::canonicalize(p)
        .map_err(|_| "That folder does not exist or cannot be accessed.".to_string())?;
    if !canonical.is_dir() {
        return Err("Only folders can be opened from the app".to_string());
    }
    // On Windows, canonicalize returns `\\?\C:\...` (or `\\?\UNC\...` for junctions to shares).
    #[cfg(target_os = "windows")]
    {
        let s = canonical.to_string_lossy();
        if s.starts_with(r"\\?\UNC\") || s.starts_with(r"\\?\unc\") {
            return Err("Network paths cannot be opened from the app".to_string());
        }
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return Ok(PathBuf::from(stripped));
        }
    }
    Ok(canonical)
}

fn locked_json() -> Value {
    json!({ "success": false, "message": "App is locked", "code": "APP_LOCKED" })
}

#[tauri::command]
fn desktop_open_path(state: State<'_, ShellState>, target_path: String) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    let folder = match resolve_openable_folder(&target_path) {
        Ok(p) => p,
        Err(msg) => return json!({ "success": false, "message": msg }),
    };
    #[cfg(target_os = "windows")]
    let status = std::process::Command::new("explorer.exe").arg(&folder).spawn();
    #[cfg(target_os = "macos")]
    let status = std::process::Command::new("open").arg(&folder).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let status = std::process::Command::new("xdg-open").arg(&folder).spawn();

    match status {
        Ok(mut child) => {
            #[cfg(unix)]
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            #[cfg(not(unix))]
            let _ = &mut child;
            json!({ "success": true, "message": "OK", "data": Value::Null })
        }
        Err(e) => json!({ "success": false, "message": format!("Failed to open path: {e}") }),
    }
}

#[tauri::command]
async fn desktop_pick_folder(state: State<'_, ShellState>, title: Option<String>) -> Result<Value, String> {
    if state.lock.is_locked() {
        return Ok(locked_json());
    }
    let picked = tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new();
        if let Some(t) = title {
            let safe_title: String = t
                .chars()
                .filter(|c| !c.is_control() && !matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'))
                .take(128)
                .collect();
            if !safe_title.trim().is_empty() {
                dialog = dialog.set_title(&safe_title);
            }
        }
        dialog.pick_folder()
    })
    .await
    .ok()
    .flatten();

    Ok(json!({
        "success": true,
        "data": picked.map(|p| p.to_string_lossy().to_string()),
    }))
}

#[tauri::command]
fn desktop_window_get_always_on_top(state: State<'_, ShellState>) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    let val = state.prefs.lock().unwrap().always_on_top;
    json!({ "success": true, "data": val })
}

#[tauri::command]
fn desktop_window_set_always_on_top(
    app: AppHandle,
    state: State<'_, ShellState>,
    enabled: bool,
) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_always_on_top(enabled);
    }
    let mut p = state.prefs.lock().unwrap();
    p.always_on_top = enabled;
    save_prefs(&state.prefs_dir, &p);
    json!({ "success": true, "data": enabled })
}

fn is_archive_or_folder_path(p: &Path) -> bool {
    if p.is_dir() {
        return true;
    }
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    matches!(ext.as_deref(), Some("cbz" | "zip" | "epub"))
}

fn push_pending_open(queue: &mut std::collections::VecDeque<PathBuf>, path: PathBuf) {
    if queue.len() >= 10 {
        queue.pop_front();
    }
    queue.push_back(path);
}

#[cfg(target_os = "windows")]
fn write_native_clipboard_text(text: &str) -> Result<(), String> {
    use std::ffi::c_void;
    const CF_UNICODETEXT: u32 = 13;
    const GMEM_MOVEABLE: u32 = 0x0002;
    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hwnd: *mut c_void) -> i32;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(format: u32, mem: *mut c_void) -> *mut c_void;
        fn CloseClipboard() -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalAlloc(flags: u32, bytes: usize) -> *mut c_void;
        fn GlobalLock(mem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(mem: *mut c_void) -> i32;
        fn GlobalFree(mem: *mut c_void) -> *mut c_void;
    }
    let wide: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
    let byte_len = wide.len() * std::mem::size_of::<u16>();
    unsafe {
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return Err("Could not open system clipboard".to_string());
        }
        let hmem = GlobalAlloc(GMEM_MOVEABLE, byte_len);
        if hmem.is_null() {
            let _ = CloseClipboard();
            return Err("Could not allocate clipboard buffer".to_string());
        }
        let dst = GlobalLock(hmem) as *mut u16;
        if dst.is_null() {
            let _ = GlobalFree(hmem);
            let _ = CloseClipboard();
            return Err("Could not lock clipboard buffer".to_string());
        }
        std::ptr::copy_nonoverlapping(wide.as_ptr(), dst, wide.len());
        let _ = GlobalUnlock(hmem);
        let _ = EmptyClipboard();
        let placed = SetClipboardData(CF_UNICODETEXT, hmem);
        let _ = CloseClipboard();
        if placed.is_null() {
            let _ = GlobalFree(hmem);
            return Err("Could not write to system clipboard".to_string());
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn write_native_clipboard_text(text: &str) -> Result<(), String> {
    use std::io::Write;
    let mut child = std::process::Command::new("pbcopy")
        .stdin(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("pbcopy failed: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err("pbcopy exited with an error".to_string())
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn write_native_clipboard_text(text: &str) -> Result<(), String> {
    use std::io::Write;
    for (bin, args) in [
        ("wl-copy", &[][..]),
        ("xclip", &["-selection", "clipboard"][..]),
        ("xsel", &["--clipboard", "--input"][..]),
    ] {
        if let Ok(mut child) = std::process::Command::new(bin)
            .args(args)
            .stdin(std::process::Stdio::piped())
            .spawn()
        {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
            if child.wait().is_ok_and(|s| s.success()) {
                return Ok(());
            }
        }
    }
    Err("No system clipboard tool available".to_string())
}

#[tauri::command]
fn desktop_clipboard_write_text(
    state: State<'_, ShellState>,
    text: String,
) -> Result<Value, String> {
    if state.lock.is_locked() {
        return Err("App is locked".to_string());
    }
    if text.len() > 2 * 1024 * 1024 {
        return Err("Clipboard text exceeds 2 MiB limit".to_string());
    }
    write_native_clipboard_text(&text)?;
    Ok(json!({ "success": true, "message": "OK", "data": Value::Null }))
}

#[tauri::command]
fn desktop_window_set_badge(
    app: AppHandle,
    state: State<'_, ShellState>,
    count: u32,
    data_url: Option<String>,
) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    if data_url.as_ref().is_some_and(|u| u.len() > 128 * 1024) {
        return json!({ "success": false, "message": "Badge icon exceeds 128 KiB limit" });
    }
    if let Some(win) = app.get_webview_window("main") {
        #[cfg(target_os = "windows")]
        {
            if count == 0 {
                let _ = win.set_overlay_icon(None);
            } else if let Some(raw_url) = data_url.as_deref() {
                if let Some(b64) = raw_url.strip_prefix("data:image/png;base64,") {
                    if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64.trim()) {
                        if let Ok(img) = tauri::image::Image::from_bytes(&bytes) {
                            let _ = win.set_overlay_icon(Some(img));
                        }
                    }
                }
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = data_url;
            let _ = win.set_badge_count(if count > 0 { Some(count as i64) } else { None });
        }
    }
    json!({ "success": true })
}

#[tauri::command]
fn desktop_window_set_progress(
    app: AppHandle,
    state: State<'_, ShellState>,
    fraction: Option<f64>,
) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    if let Some(win) = app.get_webview_window("main") {
        let bar = match fraction {
            Some(f) if f.is_finite() && f >= 0.0 => ProgressBarState {
                status: Some(ProgressBarStatus::Normal),
                progress: Some((f.clamp(0.0, 1.0) * 100.0).round() as u64),
            },
            _ => ProgressBarState {
                status: Some(ProgressBarStatus::None),
                progress: None,
            },
        };
        let _ = win.set_progress_bar(bar);
    }
    json!({ "success": true })
}

#[tauri::command]
fn desktop_window_toggle_fullscreen(app: AppHandle, state: State<'_, ShellState>) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    if let Some(win) = app.get_webview_window("main") {
        let cur = win.is_fullscreen().unwrap_or(false);
        let _ = win.set_fullscreen(!cur);
        return json!({ "success": true, "data": !cur });
    }
    json!({ "success": false, "data": false })
}

#[tauri::command]
fn desktop_capture_get_hidden(state: State<'_, ShellState>) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    let val = state.prefs.lock().unwrap().capture_hidden;
    json!({ "success": true, "data": val })
}

#[tauri::command]
fn desktop_capture_set_hidden(
    app: AppHandle,
    state: State<'_, ShellState>,
    hidden: bool,
) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    for win in app.webview_windows().values() {
        let _ = win.set_content_protected(hidden);
    }
    let mut p = state.prefs.lock().unwrap();
    p.capture_hidden = hidden;
    save_prefs(&state.prefs_dir, &p);
    json!({ "success": true, "data": hidden })
}

#[tauri::command]
fn desktop_close_to_tray_get(state: State<'_, ShellState>) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    let enabled = state.tray_available && state.prefs.lock().unwrap().close_to_tray;
    json!({ "success": true, "data": { "supported": state.tray_available, "enabled": enabled } })
}

#[tauri::command]
fn desktop_close_to_tray_set(state: State<'_, ShellState>, enabled: bool) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    if !state.tray_available {
        return json!({
            "success": true,
            "data": { "supported": false, "enabled": false }
        });
    }
    let mut p = state.prefs.lock().unwrap();
    p.close_to_tray = enabled;
    save_prefs(&state.prefs_dir, &p);
    json!({ "success": true, "data": { "supported": true, "enabled": enabled } })
}

#[tauri::command]
fn desktop_startup_background_get(state: State<'_, ShellState>) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    let saved = state.prefs.lock().unwrap().startup_background;
    let actual = query_os_autostart().unwrap_or(saved);
    json!({ "success": true, "data": { "supported": true, "enabled": actual } })
}

#[tauri::command]
fn desktop_startup_background_set(state: State<'_, ShellState>, enabled: bool) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    if let Err(msg) = apply_os_autostart(enabled) {
        state.logs.push("autostart", &msg);
        return json!({ "success": false, "message": msg });
    }
    let mut p = state.prefs.lock().unwrap();
    p.startup_background = enabled;
    save_prefs(&state.prefs_dir, &p);
    json!({ "success": true, "data": { "supported": true, "enabled": enabled } })
}

fn storage_mode_payload(state: &ShellState, desired_shared: bool) -> Value {
    json!({
        "supported": !state.env_overridden,
        "shared": desired_shared,
        "activeShared": state.active_shared,
        "restartRequired": !state.env_overridden && desired_shared != state.active_shared,
        "envOverridden": state.env_overridden,
        "activePath": state.data_dir.to_string_lossy(),
        "sharedPath": state.shared_data_dir.to_string_lossy(),
        "separatePath": state.separate_data_dir.to_string_lossy(),
    })
}

#[tauri::command]
fn desktop_storage_get_state(state: State<'_, ShellState>) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    let desired = state.prefs.lock().unwrap().share_data_with_web;
    json!({ "success": true, "data": storage_mode_payload(&state, desired) })
}

#[tauri::command]
fn desktop_storage_set_shared(state: State<'_, ShellState>, shared: bool) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    if state.env_overridden {
        return json!({
            "success": false,
            "message": "Storage path is pinned by PROJEKT_MANGA_DATA_DIR."
        });
    }
    let mut p = state.prefs.lock().unwrap();
    p.share_data_with_web = shared;
    save_prefs(&state.prefs_dir, &p);
    drop(p);
    json!({ "success": true, "data": storage_mode_payload(&state, shared) })
}

#[tauri::command]
fn desktop_app_relaunch(app: AppHandle, state: State<'_, ShellState>) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    match state.relaunch(&app) {
        Ok(()) => json!({ "success": true }),
        Err(msg) => json!({ "success": false, "message": msg }),
    }
}

/// Returns the exact unwrapped `DesktopDiagnostics` payload expected by
/// `apps/web/src/lib/diagnostics.ts` (`bridge.diagnostics.collect()`).
#[tauri::command]
async fn desktop_diagnostics_collect(state: State<'_, ShellState>) -> Result<Value, String> {
    if state.lock.is_locked() {
        return Err("App is locked".to_string());
    }
    let db_main = std::fs::metadata(&state.db_path).map(|m| m.len()).unwrap_or(0);
    let db_wal = std::fs::metadata(format!("{}-wal", state.db_path.to_string_lossy()))
        .map(|m| m.len())
        .unwrap_or(0);
    let db_shm = std::fs::metadata(format!("{}-shm", state.db_path.to_string_lossy()))
        .map(|m| m.len())
        .unwrap_or(0);
    let db_bytes = db_main.saturating_add(db_wal).saturating_add(db_shm);
    let server_db_mb = ((db_bytes as f64 / (1024.0 * 1024.0)) * 10.0).round() / 10.0;
    let ext_dir = state.data_dir.join("installed-extensions");
    let installed_bundles = count_source_bundles_recursive(&ext_dir, 0);
    let free_bytes = pm_server::downloads::free_disk_bytes(&state.data_dir);
    let low_disk_space = free_bytes.is_some_and(|b| b < 512 * 1024 * 1024);
    let free_gb = free_bytes
        .map(|b| ((b as f64 / (1024.0 * 1024.0 * 1024.0)) * 10.0).round() / 10.0);
    let rss_mb = pm_server::process_rss_mb();
    let signed_in = pm_server::legacy_profile::active_user_id(&state.db_path)
        .ok()
        .flatten()
        .is_some();
    let uptime = state.server.started_at.elapsed().as_secs();
    let prefs = state.prefs.lock().unwrap().clone();
    let upd = state.updater.state_json().await;
    let logs_main = state.logs.snapshot();

    Ok(json!({
        "appVersion": env!("CARGO_PKG_VERSION"),
        "electronVersion": "Tauri 2",
        "nodeVersion": format!("Rust pm-server {}", env!("CARGO_PKG_VERSION")),
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "localDbVersion": 1,
        "localDbMigrationOk": true,
        "localDbError": Value::Null,
        "managedServers": true,
        "packaged": !cfg!(debug_assertions),
        "appUptimeSeconds": uptime,
        "appMemoryMb": if rss_mb > 0 { json!(rss_mb) } else { Value::Null },
        "storage": {
            "lowDiskSpace": low_disk_space,
            "freeGb": free_gb,
            "serverDbMb": server_db_mb,
            "localCacheMb": 0,
            "installedSourceBundles": installed_bundles,
        },
        "servers": {
            "api": {
                "started": true,
                "running": true,
                "uptimeSeconds": uptime,
                "exitCode": Value::Null,
                "exitSignal": Value::Null,
                "ready": true,
                "readyError": Value::Null,
                "usingBundledNode": true,
            },
            "web": {
                "started": true,
                "running": true,
                "uptimeSeconds": uptime,
                "exitCode": Value::Null,
                "exitSignal": Value::Null,
                "ready": true,
                "readyError": Value::Null,
                "usingBundledNode": true,
            },
        },
        "update": {
            "status": upd.get("status").and_then(|v| v.as_str()).unwrap_or("idle"),
            "availableVersion": upd.get("availableVersion").cloned().unwrap_or(Value::Null),
            "error": upd.get("error").cloned().unwrap_or(Value::Null),
        },
        "settings": {
            "closeToTray": state.tray_available && prefs.close_to_tray,
            "hideFromCapture": prefs.capture_hidden,
            "appLock": state.lock.state_json().get("enabled").and_then(|v| v.as_bool()).unwrap_or(false),
            "signedIn": signed_in,
        },
        "startupErrors": [],
        "logs": {
            "api": [],
            "web": [],
            "main": logs_main,
        },
    }))
}

// ─── App PIN Lock Commands ───────────────────────────────────────────────────

#[tauri::command]
fn desktop_lock_get_state(state: State<'_, ShellState>) -> Value {
    json!({ "success": true, "data": state.lock.state_json() })
}

#[tauri::command]
fn desktop_lock_set(
    state: State<'_, ShellState>,
    current_pin: Option<String>,
    new_pin: String,
    idle_minutes: u64,
) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    match state
        .lock
        .set_lock(current_pin.as_deref(), &new_pin, idle_minutes)
    {
        Ok(data) => json!({ "success": true, "data": data }),
        Err(msg) => json!({ "success": false, "message": msg }),
    }
}

#[tauri::command]
fn desktop_lock_clear(state: State<'_, ShellState>, current_pin: String) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    match state.lock.clear_lock(&current_pin) {
        Ok(data) => json!({ "success": true, "data": data }),
        Err(msg) => json!({ "success": false, "message": msg }),
    }
}

#[tauri::command]
fn desktop_lock_now(app: AppHandle, state: State<'_, ShellState>) -> Value {
    json!({ "success": true, "data": state.lock.lock_now(&app) })
}

#[tauri::command]
fn desktop_lock_unlock(app: AppHandle, state: State<'_, ShellState>, pin: String) -> Value {
    state.lock.unlock(&app, &pin)
}

// ─── GitHub Releases Updater Commands ────────────────────────────────────────

#[tauri::command]
async fn desktop_update_get_state(state: State<'_, ShellState>) -> Result<Value, String> {
    if state.lock.is_locked() {
        return Ok(locked_json());
    }
    Ok(json!({ "success": true, "data": state.updater.state_json().await }))
}

#[tauri::command]
async fn desktop_update_check(state: State<'_, ShellState>) -> Result<Value, String> {
    if state.lock.is_locked() {
        return Ok(locked_json());
    }
    Ok(json!({ "success": true, "data": state.updater.check().await }))
}

#[tauri::command]
async fn desktop_update_download(state: State<'_, ShellState>) -> Result<Value, String> {
    if state.lock.is_locked() {
        return Ok(locked_json());
    }
    Ok(json!({ "success": true, "data": state.updater.download().await }))
}

#[tauri::command]
async fn desktop_update_install_now(
    app: AppHandle,
    state: State<'_, ShellState>,
) -> Result<Value, String> {
    if state.lock.is_locked() {
        return Ok(locked_json());
    }
    match state.updater.install_now().await {
        Ok(()) => {
            state.shutdown_and_exit_async(&app).await;
            Ok(json!({ "success": true, "data": Value::Null }))
        }
        Err(msg) => Ok(json!({ "success": false, "message": msg })),
    }
}

#[tauri::command]
async fn desktop_update_now(
    state: State<'_, ShellState>,
) -> Result<Value, String> {
    if state.lock.is_locked() {
        return Ok(locked_json());
    }
    // Match Electron updater.ts: download in the background, stop at `status: "downloaded"` so
    // AppUpdateDial lets the user choose "Restart to update" or "Later", and arm install-on-quit.
    let st = state.updater.download().await;
    if st.get("status").and_then(|v| v.as_str()) == Some("downloaded") {
        state.updater.arm_install_on_quit().await;
    }
    Ok(json!({ "success": true, "data": st }))
}

#[tauri::command]
async fn desktop_update_dismiss(
    state: State<'_, ShellState>,
    choice: String,
) -> Result<Value, String> {
    if state.lock.is_locked() {
        return Ok(locked_json());
    }
    Ok(json!({ "success": true, "data": state.updater.dismiss(&choice).await }))
}

// ─── Source Browser Cloudflare Capture Command ───────────────────────────────

#[tauri::command]
async fn desktop_notify(
    app: AppHandle,
    state: State<'_, ShellState>,
    title: String,
    body: String,
    tag: Option<String>,
    destination: Option<String>,
) -> Result<Value, String> {
    let clean_title = title.trim();
    if clean_title.is_empty() {
        return Err("Notification title cannot be empty".to_string());
    }
    let title_owned: String = clean_title.chars().take(200).collect();
    let body_owned: String = body.trim().chars().take(500).collect();
    let icon_path = notifications::ensure_notification_icon(&state.prefs_dir);
    let app_clone = app.clone();
    tokio::task::spawn_blocking(move || {
        notifications::show_native_notification(
            app_clone,
            title_owned,
            body_owned,
            tag,
            destination,
            icon_path,
        )
    })
    .await
    .map_err(|e| format!("Notification task failed: {e}"))??;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
async fn desktop_open_oauth_popup(
    app: AppHandle,
    state: State<'_, ShellState>,
    url: String,
) -> Result<Value, String> {
    let parsed = Url::parse(url.trim()).map_err(|_| "Invalid tracker authorization URL".to_string())?;
    let host = parsed.host_str().unwrap_or("");
    if parsed.scheme() != "https" || !is_allowed_oauth_host(host) {
        return Err("Authorization URL host is not an allowed tracker".to_string());
    }
    let port = state.server.port;
    let app_for_main = app.clone();
    app.run_on_main_thread(move || {
        open_oauth_popup(&app_for_main, parsed, port);
    })
    .map_err(|e| format!("Could not open tracker authorization window: {e}"))?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
async fn desktop_source_open_browser(
    app: AppHandle,
    state: State<'_, ShellState>,
    source_id: String,
    close_when_passed: Option<bool>,
    show: Option<bool>,
) -> Result<Value, String> {
    if state.lock.is_locked() {
        return Ok(locked_json());
    }
    Ok(source_browser::open_and_capture(
        app,
        &state.db_path,
        &state.server,
        source_id,
        close_when_passed.unwrap_or(false),
        show.unwrap_or(true),
    )
    .await)
}

// ─── Local Comic Archives Commands ───────────────────────────────────────────

fn archive_data_dir(state: &ShellState) -> Result<PathBuf, String> {
    if state.lock.is_locked() {
        return Err("App is locked".into());
    }
    let user = pm_server::legacy_profile::active_user_id(&state.db_path)
        .map_err(|error| format!("Resolve local comic profile: {error}"))?;
    Ok(archives::profile_dir(&state.data_dir, user.as_deref()))
}

#[tauri::command]
fn desktop_archives_list(state: State<'_, ShellState>) -> Result<Vec<archives::LocalArchiveRecord>, String> {
    Ok(archives::list_archives(&archive_data_dir(&state)?))
}

#[tauri::command]
async fn desktop_archives_import(
    state: State<'_, ShellState>,
    kind: Option<String>,
) -> Result<Option<archives::LocalArchiveRecord>, String> {
    let is_folder = kind.as_deref() == Some("folder");
    let data_dir = archive_data_dir(&state)?;
    tokio::task::spawn_blocking(move || {
        let picked = if is_folder {
            rfd::FileDialog::new()
                .set_title("Choose a comic folder")
                .pick_folder()
        } else {
            rfd::FileDialog::new()
                .set_title("Choose a comic archive")
                .add_filter("Comic archives", &["cbz", "zip", "epub"])
                .pick_file()
        };
        let Some(path) = picked else {
            return Ok(None);
        };
        archives::import_path(&data_dir, &path, !is_folder).map(Some)
    })
    .await
    .map_err(|e| format!("Task error: {e}"))?
}

#[tauri::command]
async fn desktop_archives_open_pending(
    state: State<'_, ShellState>,
) -> Result<Option<archives::LocalArchiveRecord>, String> {
    let pending = state.pending_open.lock().unwrap().pop_front();
    let Some(path) = pending else {
        return Ok(None);
    };
    let data_dir = archive_data_dir(&state)?;
    let copy_in = path.is_file();
    tokio::task::spawn_blocking(move || archives::import_path(&data_dir, &path, copy_in).map(Some))
        .await
        .map_err(|e| format!("Task error: {e}"))?
}

#[tauri::command]
async fn desktop_archives_import_dropped(
    state: State<'_, ShellState>,
    file_path: String,
) -> Result<archives::LocalArchiveRecord, String> {
    let data_dir = archive_data_dir(&state)?;
    let trimmed = file_path.trim();
    let canonical = if !trimmed.is_empty() {
        let requested = PathBuf::from(trimmed);
        let canon = std::fs::canonicalize(&requested)
            .map_err(|_| "Dropped file does not exist or cannot be accessed".to_string())?;
        let authorized = {
            let mut drops = state.allowed_drops.lock().unwrap();
            drops.remove(&canon) || drops.remove(&requested)
        };
        if !authorized {
            return Err("File was not dropped onto the application window".to_string());
        }
        canon
    } else {
        // WebView2 DOM File objects omit `.path`; fall back to the OS path captured by
        // Tauri's native `DragDropEvent::Drop` listener.
        let mut drops = state.allowed_drops.lock().unwrap();
        let next = drops
            .iter()
            .next()
            .cloned()
            .ok_or_else(|| "File was not dropped onto the application window".to_string())?;
        drops.remove(&next);
        std::fs::canonicalize(&next)
            .map_err(|_| "Dropped file does not exist or cannot be accessed".to_string())?
    };
    let copy_in = canonical.is_file();
    tokio::task::spawn_blocking(move || archives::import_path(&data_dir, &canonical, copy_in))
        .await
        .map_err(|e| format!("Task error: {e}"))?
}

#[tauri::command]
fn desktop_archives_library_folders(state: State<'_, ShellState>) -> Result<Vec<String>, String> {
    Ok(archives::library_folders(&archive_data_dir(&state)?))
}

#[tauri::command]
async fn desktop_archives_add_library_folder(state: State<'_, ShellState>) -> Result<Value, String> {
    let data_dir = archive_data_dir(&state)?;
    tokio::task::spawn_blocking(move || {
        let Some(folder) = rfd::FileDialog::new()
            .set_title("Add local comic library folder")
            .pick_folder()
        else {
            return Ok(Value::Null);
        };
        let (folders, scan) =
            archives::add_library_folder(&data_dir, folder.to_string_lossy().to_string())?;
        Ok(json!({
            "folders": folders,
            "added": scan.added,
            "removed": scan.removed,
            "failed": scan.failed,
        }))
    })
    .await
    .map_err(|e| format!("Task error: {e}"))?
}

#[tauri::command]
async fn desktop_archives_remove_library_folder(
    state: State<'_, ShellState>,
    folder: String,
) -> Result<Value, String> {
    let data_dir = archive_data_dir(&state)?;
    tokio::task::spawn_blocking(move || {
        let (folders, scan) = archives::remove_library_folder(&data_dir, &folder)?;
        Ok(json!({
            "folders": folders,
            "added": scan.added,
            "removed": scan.removed,
            "failed": scan.failed,
        }))
    })
    .await
    .map_err(|e| format!("Task error: {e}"))?
}

#[tauri::command]
async fn desktop_archives_rescan(state: State<'_, ShellState>) -> Result<archives::LibraryScan, String> {
    let data_dir = archive_data_dir(&state)?;
    tokio::task::spawn_blocking(move || archives::rescan_library_folders(&data_dir))
        .await
        .map_err(|e| format!("Task error: {e}"))?
}

#[tauri::command]
async fn desktop_archives_page(
    state: State<'_, ShellState>,
    id: String,
    index: usize,
) -> Result<archives::ArchivePagePayload, String> {
    let data_dir = archive_data_dir(&state)?;
    let profile = data_dir.clone();
    let page = tokio::task::spawn_blocking(move || archives::read_archive_page(&data_dir, &id, index))
        .await
        .map_err(|e| format!("Task error: {e}"))??;
    if archive_data_dir(&state)? != profile {
        return Err("The account changed. Please try again.".into());
    }
    Ok(page)
}

#[tauri::command]
fn desktop_archives_remove(state: State<'_, ShellState>, id: String) -> Result<bool, String> {
    archives::remove_archive(&archive_data_dir(&state)?, &id)
}

fn build_bridge_init_script(port: u16) -> String {
    format!(
        r#"(function() {{
  if (window.top !== window || window.location.origin !== 'http://127.0.0.1:{port}') return;
  window.__PROJEKT_MANGA_RUNTIME__ = {{ shell: 'tauri-2', backend: 'rust-axum', port: {port} }};
  const invoke = (cmd, args) => {{
    const api = window.__TAURI_INTERNALS__ || (window.__TAURI__ && window.__TAURI__.core);
    if (!api || typeof api.invoke !== 'function') {{
      return Promise.reject(new Error('Tauri IPC unavailable'));
    }}
    return api.invoke(cmd, args || {{}});
  }};
  const b64ToBytes = (b64) => {{
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }};
  const commandListeners = new Set();
  window.__PM_DISPATCH_COMMAND__ = (cmd) => {{
    for (const fn of commandListeners) {{
      try {{ fn(cmd); }} catch {{}}
    }}
  }};
  // Intentionally omit `window.desktop.data` so @projekt-manga/api-client uses the
  // embedded in-process Rust SQLite server on 127.0.0.1:{port} directly (zero dual-DB RAM).
  window.desktop = {{
    apiBaseUrl: 'http://127.0.0.1:{port}/api',
    openPath: (targetPath) => invoke('desktop_open_path', {{ targetPath }}),
    pickFolder: (title) => invoke('desktop_pick_folder', {{ title: title || null }}),
    clipboard: {{
      writeText: (text) => invoke('desktop_clipboard_write_text', {{ text: String(text || '') }}),
    }},
    init: {{
      getState: () => invoke('desktop_init_get_state'),
    }},
    diagnostics: {{
      collect: () => invoke('desktop_diagnostics_collect'),
    }},
    update: {{
      getState: () => invoke('desktop_update_get_state'),
      check: () => invoke('desktop_update_check'),
      download: () => invoke('desktop_update_download'),
      installNow: () => invoke('desktop_update_install_now'),
      updateNow: () => invoke('desktop_update_now'),
      dismiss: (choice) => invoke('desktop_update_dismiss', {{ choice: String(choice || 'later') }}),
    }},
    startupBackground: {{
      getState: () => invoke('desktop_startup_background_get'),
      setEnabled: (enabled) => invoke('desktop_startup_background_set', {{ enabled: !!enabled }}),
    }},
    closeToTray: {{
      getState: () => invoke('desktop_close_to_tray_get'),
      setEnabled: (enabled) => invoke('desktop_close_to_tray_set', {{ enabled: !!enabled }}),
    }},
    storage: {{
      getState: () => invoke('desktop_storage_get_state'),
      setShared: (shared) => invoke('desktop_storage_set_shared', {{ shared: !!shared }}),
      relaunch: () => invoke('desktop_app_relaunch'),
    }},
    source: {{
      openBrowser: (sourceId, options) => invoke('desktop_source_open_browser', {{
        sourceId,
        closeWhenPassed: !!(options && options.closeWhenPassed),
        show: options && options.show !== undefined ? !!options.show : true,
      }}),
    }},
    notifications: {{
      show: (input) => invoke('desktop_notify', {{
        title: String((input && input.title) || ''),
        body: String((input && input.body) || ''),
        tag: input && input.tag ? String(input.tag) : null,
        destination: input && input.destination ? String(input.destination) : null,
      }}),
    }},
    trackers: {{
      openAuthorize: (url) => invoke('desktop_open_oauth_popup', {{ url: String(url || '') }}),
    }},
    window: {{
      getAlwaysOnTop: () => invoke('desktop_window_get_always_on_top'),
      setAlwaysOnTop: (enabled) => invoke('desktop_window_set_always_on_top', {{ enabled: !!enabled }}),
      setProgress: (fraction) => invoke('desktop_window_set_progress', {{
        fraction: typeof fraction === 'number' ? fraction : null,
      }}),
      setBadge: (count, dataUrl) => invoke('desktop_window_set_badge', {{
        count: Math.max(0, Math.floor(Number(count) || 0)),
        dataUrl: typeof dataUrl === 'string' ? dataUrl : null,
      }}),
    }},
    lock: {{
      getState: () => invoke('desktop_lock_get_state'),
      set: (input) => invoke('desktop_lock_set', {{
        currentPin: input && input.currentPin ? String(input.currentPin) : null,
        newPin: String((input && input.newPin) || ''),
        idleMinutes: Number((input && input.idleMinutes) || 0),
      }}),
      clear: (input) => invoke('desktop_lock_clear', {{
        currentPin: String((input && input.currentPin) || ''),
      }}),
      lockNow: () => invoke('desktop_lock_now'),
    }},
    capture: {{
      getHidden: () => invoke('desktop_capture_get_hidden'),
      setHidden: (hidden) => invoke('desktop_capture_set_hidden', {{ hidden: !!hidden }}),
    }},
    archives: {{
      list: () => invoke('desktop_archives_list'),
      import: (kind) => invoke('desktop_archives_import', {{ kind: kind || 'file' }}),
      openPending: () => invoke('desktop_archives_open_pending'),
      importDropped: (file) => invoke('desktop_archives_import_dropped', {{
        filePath: (file && file.path) || '',
      }}),
      libraryFolders: () => invoke('desktop_archives_library_folders'),
      addLibraryFolder: () => invoke('desktop_archives_add_library_folder'),
      removeLibraryFolder: (folder) => invoke('desktop_archives_remove_library_folder', {{ folder }}),
      rescan: () => invoke('desktop_archives_rescan'),
      page: (id, index) => invoke('desktop_archives_page', {{ id, index }}).then((p) => ({{
        bytes: b64ToBytes(p.bytesBase64),
        mime: p.mime,
      }})),
      remove: (id) => invoke('desktop_archives_remove', {{ id }}),
    }},
    commands: {{
      subscribe: (listener) => {{
        if (typeof listener !== 'function') return () => {{}};
        commandListeners.add(listener);
        return () => {{ commandListeners.delete(listener); }};
      }},
    }},
    auth: {{
      clearCachedSession: () => Promise.resolve({{ success: true }}),
      syncCachedSession: () => Promise.resolve({{ success: true }}),
    }},
  }};

  // Global desktop keyboard accelerators matching Electron's app-menu.ts.
  window.addEventListener('keydown', (e) => {{
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === 'F11' && !mod && !e.altKey) {{
      e.preventDefault();
      invoke('desktop_window_toggle_fullscreen').catch(() => {{}});
      return;
    }}
    if (e.altKey && !mod && !e.shiftKey) {{
      if (e.key === 'ArrowLeft') {{ e.preventDefault(); history.back(); return; }}
      if (e.key === 'ArrowRight') {{ e.preventDefault(); history.forward(); return; }}
    }}
    if (!mod || e.altKey) return;
    if (e.shiftKey && e.key.toLowerCase() === 'p') {{
      e.preventDefault();
      window.__PM_DISPATCH_COMMAND__({{ type: 'command-palette' }});
      return;
    }}
    if (e.shiftKey) return;
    const routes = {{ '1': '/', '2': '/discover', '3': '/history', '4': '/downloads', '5': '/upcoming', ',': '/settings' }};
    const dest = routes[e.key];
    if (dest) {{
      e.preventDefault();
      window.__PM_DISPATCH_COMMAND__({{ type: 'navigate', path: dest }});
    }}
  }}, true);
}})();"#
    )
}

fn dispatch_renderer_command(app: &AppHandle, cmd: Value) {
    if app
        .try_state::<ShellState>()
        .is_some_and(|s| s.lock.is_locked())
    {
        return;
    }
    let _ = app.emit("desktop:command", &cmd);
    if let Some(win) = app.get_webview_window("main") {
        let js = format!("window.__PM_DISPATCH_COMMAND__ && window.__PM_DISPATCH_COMMAND__({cmd});");
        let _ = win.eval(&js);
    }
}

fn show_or_unlock_main(app: &AppHandle) {
    let state = app.state::<ShellState>();
    if state.lock.is_locked() {
        app_lock::show_lock_window(app);
        return;
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

#[cfg(target_os = "macos")]
fn setup_app_menu(app: &AppHandle) -> tauri::Result<()> {
    use tauri::menu::{PredefinedMenuItem, Submenu};
    let settings_item = MenuItem::with_id(app, "menu-settings", "Settings…", true, Some("CmdOrCtrl+,"))?;
    let quit_item = MenuItem::with_id(app, "menu-quit", "Quit Projekt Manga", true, Some("CmdOrCtrl+Q"))?;
    let file_menu = Submenu::with_items(app, "File", true, &[&settings_item, &quit_item])?;

    let undo = PredefinedMenuItem::undo(app, None)?;
    let redo = PredefinedMenuItem::redo(app, None)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let cut = PredefinedMenuItem::cut(app, None)?;
    let copy = PredefinedMenuItem::copy(app, None)?;
    let paste = PredefinedMenuItem::paste(app, None)?;
    let select_all = PredefinedMenuItem::select_all(app, None)?;
    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[&undo, &redo, &sep1, &cut, &copy, &paste, &select_all],
    )?;

    let update_lib = MenuItem::with_id(app, "menu-update-library", "Update Library", true, None::<&str>)?;
    let reload_item = MenuItem::with_id(app, "menu-reload", "Reload", true, Some("CmdOrCtrl+R"))?;
    let fullscreen = MenuItem::with_id(app, "menu-fullscreen", "Toggle Fullscreen", true, Some("F11"))?;
    let view_menu = Submenu::with_items(
        app,
        "View",
        true,
        &[&update_lib, &reload_item, &fullscreen],
    )?;

    let shortcuts = MenuItem::with_id(app, "menu-shortcuts", "Command Palette", true, Some("CmdOrCtrl+Shift+P"))?;
    let check_updates = MenuItem::with_id(app, "menu-check-updates", "Check for Updates", true, None::<&str>)?;
    let help_menu = Submenu::with_items(app, "Help", true, &[&shortcuts, &check_updates])?;

    let menu = Menu::with_items(app, &[&file_menu, &edit_menu, &view_menu, &help_menu])?;
    app.set_menu(menu)?;
    app.on_menu_event(|app, event| match event.id().as_ref() {
        "menu-settings" => {
            show_or_unlock_main(app);
            dispatch_renderer_command(app, json!({ "type": "navigate", "path": "/settings" }));
        }
        "menu-quit" => {
            if let Some(shell) = app.try_state::<ShellState>() {
                shell.shutdown_and_exit(app);
            }
        }
        "menu-update-library" => {
            show_or_unlock_main(app);
            dispatch_renderer_command(app, json!({ "type": "update-library" }));
        }
        "menu-reload" => {
            if app.try_state::<ShellState>().is_some_and(|s| s.lock.is_locked()) {
                return;
            }
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.eval("window.location.reload();");
            }
        }
        "menu-fullscreen" => {
            if app.try_state::<ShellState>().is_some_and(|s| s.lock.is_locked()) {
                return;
            }
            if let Some(win) = app.get_webview_window("main") {
                let cur = win.is_fullscreen().unwrap_or(false);
                let _ = win.set_fullscreen(!cur);
            }
        }
        "menu-shortcuts" => {
            show_or_unlock_main(app);
            dispatch_renderer_command(app, json!({ "type": "command-palette" }));
        }
        "menu-check-updates" => {
            if app.try_state::<ShellState>().is_some_and(|s| s.lock.is_locked()) {
                show_or_unlock_main(app);
                return;
            }
            show_or_unlock_main(app);
            dispatch_renderer_command(app, json!({ "type": "navigate", "path": "/settings#about" }));
            if let Some(shell) = app.try_state::<ShellState>() {
                let upd = shell.updater.clone();
                shell._rt.spawn(async move {
                    let _ = upd.check().await;
                });
            }
        }
        _ => {}
    });
    Ok(())
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, "show", "Show Projekt Manga", true, None::<&str>)?;
    let update_lib_item = MenuItem::with_id(app, "update-library", "Update Library", true, None::<&str>)?;
    let check_updates_item = MenuItem::with_id(app, "check-updates", "Check for Updates", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&show_item, &update_lib_item, &check_updates_item, &quit_item],
    )?;

    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("Projekt Manga")
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_or_unlock_main(app),
            "update-library" => {
                show_or_unlock_main(app);
                dispatch_renderer_command(app, json!({ "type": "update-library" }));
            }
            "check-updates" => {
                if app.try_state::<ShellState>().is_some_and(|s| s.lock.is_locked()) {
                    show_or_unlock_main(app);
                    return;
                }
                show_or_unlock_main(app);
                dispatch_renderer_command(app, json!({ "type": "navigate", "path": "/settings#about" }));
                if let Some(shell) = app.try_state::<ShellState>() {
                    let upd = shell.updater.clone();
                    shell._rt.spawn(async move {
                        let _ = upd.check().await;
                    });
                }
            }
            "quit" => {
                app.state::<ShellState>().shutdown_and_exit(app);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_or_unlock_main(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    let _tray = builder.build(app)?;
    Ok(())
}

fn main() {
    let start_hidden = std::env::args().any(|a| a == "--hidden");
    let pending_cli_archives = find_cli_archive_args();

    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("create tokio runtime");

    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            get_runtime_info,
            desktop_init_get_state,
            desktop_open_path,
            desktop_pick_folder,
            desktop_clipboard_write_text,
            desktop_window_get_always_on_top,
            desktop_window_set_always_on_top,
            desktop_window_set_progress,
            desktop_window_set_badge,
            desktop_window_toggle_fullscreen,
            desktop_capture_get_hidden,
            desktop_capture_set_hidden,
            desktop_close_to_tray_get,
            desktop_close_to_tray_set,
            desktop_startup_background_get,
            desktop_startup_background_set,
            desktop_storage_get_state,
            desktop_storage_set_shared,
            desktop_app_relaunch,
            desktop_diagnostics_collect,
            desktop_lock_get_state,
            desktop_lock_set,
            desktop_lock_clear,
            desktop_lock_now,
            desktop_lock_unlock,
            desktop_update_get_state,
            desktop_update_check,
            desktop_update_download,
            desktop_update_install_now,
            desktop_update_now,
            desktop_update_dismiss,
            desktop_source_open_browser,
            desktop_notify,
            desktop_open_oauth_popup,
            desktop_archives_list,
            desktop_archives_import,
            desktop_archives_open_pending,
            desktop_archives_import_dropped,
            desktop_archives_library_folders,
            desktop_archives_add_library_folder,
            desktop_archives_remove_library_folder,
            desktop_archives_rescan,
            desktop_archives_page,
            desktop_archives_remove,
        ])
        .setup(move |app| {
            let prefs_dir = resolve_desktop_prefs_dir();
            // OS-level single-instance lock + focus/CLI forwarding (eliminates dual-launch races).
            let instance_guard = acquire_single_instance_lock(&prefs_dir);
            if instance_guard.is_none() {
                for _ in 0..3 {
                    if try_activate_existing_instance(
                        &rt,
                        &prefs_dir,
                        pending_cli_archives.first().map(|p| p.as_path()),
                    ) {
                        std::process::exit(0);
                    }
                    std::thread::sleep(Duration::from_millis(200));
                }
                std::process::exit(0);
            }
            if try_activate_existing_instance(
                &rt,
                &prefs_dir,
                pending_cli_archives.first().map(|p| p.as_path()),
            ) {
                std::process::exit(0);
            }

            let prefs_file_exists = prefs_dir.join("desktop-prefs.json").exists();
            let saved_prefs = load_prefs(&prefs_dir);
            if !prefs_file_exists && !cfg!(debug_assertions) && saved_prefs.startup_background {
                let _ = apply_os_autostart(true);
                save_prefs(&prefs_dir, &saved_prefs);
            }
            let env_override = std::env::var("PROJEKT_MANGA_DATA_DIR").ok();
            let storage = resolve_storage_dirs_for(
                env_override.as_deref(),
                default_desktop_root_dir(),
                detect_dev_server_data_dir(),
                saved_prefs.share_data_with_web,
            );
            let data_dir = storage.active_dir.clone();
            let db_path = data_dir.join("projektmanga.db");
            let web_spa_dir = resolve_web_spa_dir(app.handle())
                .map_err(|error| startup_error(error.to_string()))?;
            let sandbox_bin = resolve_sandbox_bin(app.handle());
            let logs = LogBuffer::new();
            let electron_root = find_electron_root(&prefs_dir, storage.env_overridden);
            let lock_mgr = Arc::new(
                AppLockManager::new(prefs_dir.clone(), electron_root.as_deref())
                    .map_err(startup_error)?,
            );
            if let Some(root) = electron_root.filter(|_| storage.active_shared) {
                let imported = pm_server::legacy_profile::import(&db_path, &root)
                    .map_err(|error| startup_error(format!("Electron profile upgrade could not finish. The original profile is retained. {error}")))?;
                archives::import_electron_archives(&root, &data_dir, &imported.user_ids)
                    .map_err(|error| startup_error(format!("Local comic upgrade could not finish. The original profile is retained. {error}")))?;
                if imported.unmatched_caches > 0 {
                    logs.push("upgrade", &format!(
                        "{} Electron account cache(s) have no matching local user. Their files were retained.",
                        imported.unmatched_caches
                    ));
                }
            }
            logs.push(
                "boot",
                &format!(
                    "Projekt Manga {} starting (Tauri 2 + Rust, storage={}, dir={})",
                    env!("CARGO_PKG_VERSION"),
                    if storage.active_shared { "shared" } else { "separate" },
                    data_dir.display()
                ),
            );

            let config = ServerConfig {
                data_dir: data_dir.clone(),
                db_path: db_path.clone(),
                extensions_dir: data_dir.join("installed-extensions"),
                thumbnails_dir: data_dir.join("thumbnails"),
                web_spa_dir,
                sandbox_bin,
            };

            let (server_handle, server_fut) = rt
                .block_on(bind_server_with_handle(config, PREFERRED_PORT))
                .map_err(|error| startup_error(error.to_string()))?;
            let port = server_handle.port;
            lock_mgr.bind_server_flag(Arc::clone(&server_handle.app_locked));

            // Record active instance metadata for single-instance focus forwarding.
            let _ = std::fs::create_dir_all(&prefs_dir);
            let _ = std::fs::create_dir_all(&data_dir);
            write_instance_file(&prefs_dir, &server_handle)
                .map_err(|error| startup_error(error.to_string()))?;

            rt.spawn(server_fut);
            logs.push("server", &format!("Embedded pm-server listening on 127.0.0.1:{port}"));

            let always_on_top = saved_prefs.always_on_top;
            let capture_hidden = saved_prefs.capture_hidden;
            let raw_bounds = saved_prefs.window_bounds.clone();
            let shared_prefs = Arc::new(Mutex::new(saved_prefs));

            let updater_mgr = DesktopUpdater::new(prefs_dir.clone(), Arc::clone(&shared_prefs));
            let starts_locked = lock_mgr.is_locked();

            // Listen for second-instance activation / CLI comic opens.
            let mut activate_rx = server_handle.activate_tx.subscribe();
            let app_for_activate = app.handle().clone();
            rt.spawn(async move {
                while let Ok(sig) = activate_rx.recv().await {
                    if let Some(p) = sig.archive_path {
                        if let Some(shell) = app_for_activate.try_state::<ShellState>() {
                            push_pending_open(&mut shell.pending_open.lock().unwrap(), p);
                        }
                        dispatch_renderer_command(&app_for_activate, json!({ "type": "open-pending" }));
                    }
                    show_or_unlock_main(&app_for_activate);
                }
            });

            // Background idle lock watcher (checks every 15s, zero CPU when lock disabled).
            let lock_for_idle = Arc::clone(&lock_mgr);
            let app_for_idle = app.handle().clone();
            rt.spawn(async move {
                let mut tick = tokio::time::interval(std::time::Duration::from_secs(15));
                loop {
                    tick.tick().await;
                    let mins = lock_for_idle.idle_minutes();
                    if mins > 0 && !lock_for_idle.is_locked() {
                        if app_lock::system_idle_seconds() >= mins * 60 {
                            let _ = lock_for_idle.lock_now(&app_for_idle);
                        }
                    }
                }
            });

            // Background update check on launch (+ every 6 hours, matching Electron updater.ts).
            let updater_bg = updater_mgr.clone();
            rt.spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                let _ = updater_bg.check().await;
                let mut interval = tokio::time::interval(std::time::Duration::from_secs(6 * 3600));
                interval.tick().await;
                loop {
                    interval.tick().await;
                    let _ = updater_bg.check().await;
                }
            });

            // OS screen-lock & sleep listener (locks immediately on Win+L / suspend).
            app_lock::spawn_os_screen_lock_listener(app.handle().clone(), Arc::clone(&lock_mgr));

            let tray_available = setup_tray(app.handle()).is_ok();
            // Only attach the native File/Edit/View/Help menu bar on macOS (where it lives in the
            // global top bar and enables Cmd+C/V/X/A in WKWebView). On Windows and Linux, omitting
            // it keeps the window free of the native menu bar; shortcuts work via WebView + JS.
            #[cfg(target_os = "macos")]
            let _ = setup_app_menu(app.handle());

            let webview_token = server_handle.webview_token.clone();
            app.manage(ShellState {
                _rt: rt,
                prefs_dir,
                data_dir,
                shared_data_dir: storage.shared_dir,
                separate_data_dir: storage.separate_dir,
                active_shared: storage.active_shared,
                env_overridden: storage.env_overridden,
                db_path,
                port,
                server: server_handle,
                prefs: shared_prefs,
                quitting: AtomicBool::new(false),
                lock: lock_mgr,
                updater: updater_mgr,
                logs,
                tray_available,
                instance_guard: Mutex::new(instance_guard),
                pending_open: Mutex::new(
                    pending_cli_archives.into_iter().collect::<std::collections::VecDeque<PathBuf>>(),
                ),
                allowed_drops: Mutex::new(HashSet::new()),
                last_bounds_save: Mutex::new(None),
            });

            let url = Url::parse(&format!("http://127.0.0.1:{port}/"))
                .expect("valid loopback URL");
            app.add_capability(json!({
                "identifier": "desktop-main",
                "description": "Desktop bridge for the embedded frontend",
                "local": false,
                "windows": ["main", "aux-*"],
                "remote": { "urls": [format!("http://127.0.0.1:{port}/*")] },
                "permissions": ["core:default", "allow-desktop-bridge"],
            }).to_string())?;
            let bridge_init = build_bridge_init_script(port);

            // Validate saved logical bounds against connected monitors (unplugged-display safety).
            let monitors: Vec<(i32, i32, u32, u32)> = app
                .available_monitors()
                .unwrap_or_default()
                .into_iter()
                .map(|m| {
                    let scale = m.scale_factor().max(0.5);
                    let pos = m.position().to_logical::<i32>(scale);
                    let sz = m.size().to_logical::<u32>(scale);
                    (pos.x, pos.y, sz.width, sz.height)
                })
                .collect();
            let bounds = raw_bounds
                .as_ref()
                .and_then(|b| restorable_bounds(b, &monitors, 960, 640));

            let app_for_nav = app.handle().clone();
            let app_for_new_win = app.handle().clone();
            let blank = Url::parse("about:blank").expect("valid blank WebView URL");
            let effective_hidden = start_hidden && tray_available;
            let mut win_builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(blank))
                .title("Projekt Manga")
                .inner_size(
                    bounds.as_ref().map(|b| b.width as f64).unwrap_or(1280.0),
                    bounds.as_ref().map(|b| b.height as f64).unwrap_or(860.0),
                )
                .min_inner_size(960.0, 640.0)
                .always_on_top(always_on_top)
                .content_protected(capture_hidden)
                .visible(!effective_hidden && !starts_locked)
                .initialization_script(&bridge_init)
                .on_navigation(move |nav_url| {
                    let host = nav_url.host_str().unwrap_or("");
                    let is_self = nav_url.scheme() == "http" && host == "127.0.0.1"
                        && nav_url.port() == Some(port);
                    if is_self {
                        return true;
                    }
                    if nav_url.scheme() == "https" && is_allowed_oauth_host(host) {
                        schedule_oauth_popup(&app_for_nav, nav_url.clone(), port);
                        return false;
                    }
                    if is_allowed_external_url(nav_url.as_str()).is_some() {
                        open_external_url(nav_url.as_str());
                    }
                    false
                })
                .on_new_window(move |new_url, _| {
                    let host = new_url.host_str().unwrap_or("");
                    if new_url.scheme() == "http" && host == "127.0.0.1" && new_url.port() == Some(port) {
                        schedule_secondary_app_window(&app_for_new_win, new_url, port);
                    } else if new_url.scheme() == "https" && is_allowed_oauth_host(host) {
                        schedule_oauth_popup(&app_for_new_win, new_url, port);
                    } else if is_allowed_external_url(new_url.as_str()).is_some() {
                        open_external_url(new_url.as_str());
                    }
                    tauri::webview::NewWindowResponse::Deny
                });

            if let Some(ref b) = bounds {
                if b.width >= 640 && b.height >= 480 {
                    win_builder = win_builder.position(b.x as f64, b.y as f64);
                }
            }

            let win = win_builder.build()?;
            #[cfg(debug_assertions)]
            if std::env::var("PROJEKT_MANGA_DEVTOOLS").as_deref() == Ok("1") {
                win.open_devtools();
            }
            let cookie = tauri::webview::Cookie::parse(format!(
                "{DESKTOP_COOKIE}={webview_token}; Domain=127.0.0.1; Path=/; HttpOnly; SameSite=Strict"
            ))
            .map_err(|error| startup_error(format!("Invalid desktop cookie: {error}")))?;
            win.set_cookie(cookie)?;
            win.navigate(url)?;
            if bounds.as_ref().is_some_and(|b| b.maximized) && !start_hidden && !starts_locked {
                let _ = win.maximize();
            }

            if starts_locked && !start_hidden {
                app_lock::show_lock_window(app.handle());
            }

            let app_handle = app.handle().clone();
            let win_clone = win.clone();
            win.on_window_event(move |event| {
                let state = app_handle.state::<ShellState>();
                match event {
                    WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                        let mut drops = state.allowed_drops.lock().unwrap();
                        if drops.len() > 256 {
                            drops.clear();
                        }
                        let mut queued_any = false;
                        for p in paths.iter().take(10) {
                            if let Ok(canon) = std::fs::canonicalize(p) {
                                drops.insert(canon.clone());
                                if is_archive_or_folder_path(&canon) {
                                    push_pending_open(&mut state.pending_open.lock().unwrap(), canon);
                                    queued_any = true;
                                }
                            }
                            drops.insert(p.clone());
                        }
                        drop(drops);
                        if queued_any {
                            dispatch_renderer_command(&app_handle, json!({ "type": "open-pending" }));
                        }
                    }
                    WindowEvent::CloseRequested { api, .. } => {
                        state.flush_prefs();
                        let close_to_tray = state.tray_available && state.prefs.lock().unwrap().close_to_tray;
                        if close_to_tray && !state.quitting.load(Ordering::Relaxed) {
                            api.prevent_close();
                            let _ = win_clone.hide();
                        } else {
                            api.prevent_close();
                            state.shutdown_and_exit(&app_handle);
                        }
                    }
                    WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
                        let maximized = win_clone.is_maximized().unwrap_or(false);
                        let mut updated = false;
                        if !maximized {
                            let scale = win_clone.scale_factor().unwrap_or(1.0).max(0.5);
                            if let (Ok(phys_pos), Ok(phys_size)) =
                                (win_clone.outer_position(), win_clone.inner_size())
                            {
                                let pos = phys_pos.to_logical::<i32>(scale);
                                let sz = phys_size.to_logical::<u32>(scale);
                                if sz.width >= 640 && sz.height >= 480 {
                                    let mut p = state.prefs.lock().unwrap();
                                    p.window_bounds = Some(WindowBounds {
                                        x: pos.x,
                                        y: pos.y,
                                        width: sz.width,
                                        height: sz.height,
                                        maximized,
                                    });
                                    updated = true;
                                }
                            }
                        } else {
                            let mut p = state.prefs.lock().unwrap();
                            if let Some(ref mut wb) = p.window_bounds {
                                wb.maximized = true;
                                updated = true;
                            }
                        }
                        if updated {
                            let now = Instant::now();
                            let mut last = state.last_bounds_save.lock().unwrap();
                            let should_flush = last
                                .map(|prev| now.duration_since(prev) >= Duration::from_millis(400))
                                .unwrap_or(true);
                            if should_flush {
                                *last = Some(now);
                                drop(last);
                                state.flush_prefs();
                            }
                        }
                    }
                    _ => {}
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Projekt Manga Tauri shell");

    app.run(|app_handle, event| {
        #[cfg(target_os = "macos")]
        match event {
            tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => {
                show_or_unlock_main(app_handle);
            }
            tauri::RunEvent::Opened { urls } => {
                let mut queued = false;
                if let Some(shell) = app_handle.try_state::<ShellState>() {
                    let mut q = shell.pending_open.lock().unwrap();
                    for u in urls {
                        if let Ok(p) = u.to_file_path() {
                            if is_archive_or_folder_path(&p) {
                                push_pending_open(&mut q, p);
                                queued = true;
                            }
                        }
                    }
                }
                if queued {
                    dispatch_renderer_command(app_handle, json!({ "type": "open-pending" }));
                }
                show_or_unlock_main(app_handle);
            }
            _ => {}
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (app_handle, event);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_storage_is_default_in_dev_and_packaged_modes() {
        let root = PathBuf::from("/appdata/@projekt-manga/desktop");
        let dev_server = PathBuf::from("/repo/apps/server/data");

        // Dev checkout: shared points at apps/server/data; separate points at desktop root.
        let dev_shared = resolve_storage_dirs_for(None, root.clone(), Some(dev_server.clone()), true);
        assert_eq!(dev_shared.active_dir, dev_server);
        assert_eq!(dev_shared.shared_dir, dev_server);
        assert_eq!(dev_shared.separate_dir, root);
        assert!(dev_shared.active_shared);
        assert!(!dev_shared.env_overridden);

        let dev_sep = resolve_storage_dirs_for(None, root.clone(), Some(dev_server.clone()), false);
        assert_eq!(dev_sep.active_dir, root);
        assert!(!dev_sep.active_shared);

        // Packaged app: shared points at desktop root; separate points at desktop root / isolated.
        let pkg_shared = resolve_storage_dirs_for(None, root.clone(), None, true);
        assert_eq!(pkg_shared.active_dir, root);
        assert_eq!(pkg_shared.separate_dir, root.join("isolated"));
        assert!(pkg_shared.active_shared);

        let pkg_sep = resolve_storage_dirs_for(None, root.clone(), None, false);
        assert_eq!(pkg_sep.active_dir, root.join("isolated"));
        assert!(!pkg_sep.active_shared);

        // Env override pins active_dir and marks env_overridden.
        let overridden = resolve_storage_dirs_for(Some("/custom/data"), root, Some(dev_server), false);
        assert_eq!(overridden.active_dir, PathBuf::from("/custom/data"));
        assert!(overridden.env_overridden);
    }

    #[test]
    fn desktop_prefs_defaults_to_shared_and_background_tray_enabled() {
        let parsed: DesktopPrefs = serde_json::from_str(r#"{}"#).unwrap();
        assert!(parsed.close_to_tray);
        assert!(parsed.startup_background);
        assert!(parsed.share_data_with_web);
        let defaults = DesktopPrefs::default();
        assert!(defaults.close_to_tray);
        assert!(defaults.startup_background);
        assert!(defaults.share_data_with_web);
    }

    #[test]
    fn all_bridge_ipc_commands_are_permitted_in_acl_and_manifest() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let perm_toml = std::fs::read_to_string(manifest_dir.join("permissions/desktop-bridge.toml"))
            .expect("read permissions/desktop-bridge.toml");
        let build_rs = std::fs::read_to_string(manifest_dir.join("build.rs"))
            .expect("read build.rs");
        let bridge_js = build_bridge_init_script(42100);

        let mut rest = bridge_js.as_str();
        while let Some(idx) = rest.find("invoke('") {
            let after = &rest[idx + "invoke('".len()..];
            let Some(end) = after.find('\'') else {
                break;
            };
            let cmd = &after[..end];
            let needle = format!("\"{cmd}\"");
            assert!(
                perm_toml.contains(&needle),
                "IPC command `{cmd}` missing from permissions/desktop-bridge.toml"
            );
            assert!(
                build_rs.contains(&needle),
                "IPC command `{cmd}` missing from build.rs AppManifest"
            );
            rest = &after[end + 1..];
        }
    }

    #[test]
    fn resolve_openable_folder_blocks_unc_relative_nul_and_files() {
        let dir = std::env::temp_dir().join(format!("pm-openable-{}", pm_server::db::new_id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("not-a-dir.txt");
        std::fs::write(&file, "hi").unwrap();

        assert!(resolve_openable_folder(&dir.to_string_lossy()).is_ok());
        #[cfg(windows)]
        {
            let verbatim = format!(r"\\?\{}", dir.to_string_lossy().trim_start_matches(r"\\?\"));
            assert!(resolve_openable_folder(&verbatim).is_ok());
            assert!(resolve_openable_folder(r"\\?\UNC\server\share\folder").is_err());
        }
        assert!(resolve_openable_folder(&file.to_string_lossy()).is_err());
        assert!(resolve_openable_folder("").is_err());
        assert!(resolve_openable_folder("relative/path").is_err());
        assert!(resolve_openable_folder(r"\\server\share\folder").is_err());
        assert!(resolve_openable_folder("//server/share/folder").is_err());
        assert!(resolve_openable_folder("C:\\bad\0path").is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn oauth_host_allowlist_matches_exact_and_subdomains_only() {
        assert!(is_allowed_oauth_host("anilist.co"));
        assert!(is_allowed_oauth_host("auth.myanimelist.net"));
        assert!(is_allowed_oauth_host("SHIKIMORI.ONE"));
        assert!(is_allowed_oauth_host("bgm.tv"));
        assert!(!is_allowed_oauth_host("evil-anilist.co"));
        assert!(!is_allowed_oauth_host("anilist.co.attacker.test"));
        assert!(!is_allowed_oauth_host("127.0.0.1"));

        let u1 = Url::parse("http://127.0.0.1:42100/settings#sync?tracker_connected=anilist").unwrap();
        assert_eq!(
            oauth_redirect_hash(&u1).as_deref(),
            Some("#sync?tracker_connected=anilist")
        );
        let u2 = Url::parse("http://127.0.0.1:42100/settings?tracker_connected=anilist#sync").unwrap();
        assert_eq!(
            oauth_redirect_hash(&u2).as_deref(),
            Some("#sync?tracker_connected=anilist")
        );
        let u3 = Url::parse("http://127.0.0.1:42100/settings?tracker_error=oops").unwrap();
        assert_eq!(
            oauth_redirect_hash(&u3).as_deref(),
            Some("#sync?tracker_error=oops")
        );
    }

    #[test]
    fn external_url_scheme_and_rate_limiter_enforce_safety() {
        assert!(is_allowed_external_url("https://github.com/example").is_some());
        assert!(is_allowed_external_url("http://example.org").is_some());
        assert!(is_allowed_external_url("mailto:support@example.org").is_some());
        assert!(is_allowed_external_url("file:///C:/Windows/cmd.exe").is_none());
        assert!(is_allowed_external_url("javascript:alert(1)").is_none());
        assert!(is_allowed_external_url("ms-msdt:foo").is_none());

        let mut q = VecDeque::new();
        let t0 = Instant::now();
        for _ in 0..5 {
            assert!(check_rate_limit(&mut q, t0, 5, Duration::from_secs(10)));
        }
        assert!(!check_rate_limit(&mut q, t0, 5, Duration::from_secs(10)));
        assert!(check_rate_limit(
            &mut q,
            t0 + Duration::from_secs(11),
            5,
            Duration::from_secs(10),
        ));
    }
}
