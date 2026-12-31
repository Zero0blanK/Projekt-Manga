//! General desktop shell IPC commands (runtime, window, clipboard, storage, diagnostics, notifications, browser).

use crate::notifications;
use crate::prefs::{apply_os_autostart, query_os_autostart, save_prefs};
use crate::source_browser;
use crate::state::{count_source_bundles_recursive, ShellState};
use crate::windows::{is_allowed_oauth_host, open_oauth_popup};
use base64::Engine;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri::{
    window::{ProgressBarState, ProgressBarStatus},
    AppHandle, Manager, State,
};
use url::Url;
// â”€â”€â”€ Tauri IPC Commands (100% `window.desktop.*` parity) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[tauri::command]
pub(crate) fn get_runtime_info(state: State<'_, ShellState>) -> Value {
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
pub(crate) fn desktop_init_get_state(state: State<'_, ShellState>) -> Value {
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
pub(crate) fn resolve_openable_folder(raw: &str) -> Result<PathBuf, String> {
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

pub(crate) fn locked_json() -> Value {
    json!({ "success": false, "message": "App is locked", "code": "APP_LOCKED" })
}

#[tauri::command]
pub(crate) fn desktop_open_path(state: State<'_, ShellState>, target_path: String) -> Value {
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
pub(crate) async fn desktop_pick_folder(state: State<'_, ShellState>, title: Option<String>) -> Result<Value, String> {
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
pub(crate) fn desktop_window_get_always_on_top(state: State<'_, ShellState>) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    let val = state.prefs.lock().unwrap().always_on_top;
    json!({ "success": true, "data": val })
}

#[tauri::command]
pub(crate) fn desktop_window_set_always_on_top(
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

pub(crate) fn is_archive_or_folder_path(p: &Path) -> bool {
    if p.is_dir() {
        return true;
    }
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    matches!(ext.as_deref(), Some("cbz" | "zip" | "epub"))
}

pub(crate) fn push_pending_open(queue: &mut std::collections::VecDeque<PathBuf>, path: PathBuf) {
    if queue.len() >= 10 {
        queue.pop_front();
    }
    queue.push_back(path);
}

#[cfg(target_os = "windows")]
pub(crate) fn write_native_clipboard_text(text: &str) -> Result<(), String> {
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
pub(crate) fn write_native_clipboard_text(text: &str) -> Result<(), String> {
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
pub(crate) fn write_native_clipboard_text(text: &str) -> Result<(), String> {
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
pub(crate) fn desktop_clipboard_write_text(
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
pub(crate) fn desktop_window_set_badge(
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
pub(crate) fn desktop_window_set_progress(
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
pub(crate) fn desktop_window_toggle_fullscreen(app: AppHandle, state: State<'_, ShellState>) -> Value {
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
pub(crate) fn desktop_capture_get_hidden(state: State<'_, ShellState>) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    let val = state.prefs.lock().unwrap().capture_hidden;
    json!({ "success": true, "data": val })
}

#[tauri::command]
pub(crate) fn desktop_capture_set_hidden(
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
pub(crate) fn desktop_close_to_tray_get(state: State<'_, ShellState>) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    let enabled = state.tray_available && state.prefs.lock().unwrap().close_to_tray;
    json!({ "success": true, "data": { "supported": state.tray_available, "enabled": enabled } })
}

#[tauri::command]
pub(crate) fn desktop_close_to_tray_set(state: State<'_, ShellState>, enabled: bool) -> Value {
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
pub(crate) fn desktop_startup_background_get(state: State<'_, ShellState>) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    let saved = state.prefs.lock().unwrap().startup_background;
    let actual = query_os_autostart().unwrap_or(saved);
    json!({ "success": true, "data": { "supported": true, "enabled": actual } })
}

#[tauri::command]
pub(crate) fn desktop_startup_background_set(state: State<'_, ShellState>, enabled: bool) -> Value {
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

pub(crate) fn storage_mode_payload(state: &ShellState, desired_shared: bool) -> Value {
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
pub(crate) fn desktop_storage_get_state(state: State<'_, ShellState>) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    let desired = state.prefs.lock().unwrap().share_data_with_web;
    json!({ "success": true, "data": storage_mode_payload(&state, desired) })
}

#[tauri::command]
pub(crate) fn desktop_storage_set_shared(state: State<'_, ShellState>, shared: bool) -> Value {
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
pub(crate) fn desktop_app_relaunch(app: AppHandle, state: State<'_, ShellState>) -> Value {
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
pub(crate) async fn desktop_diagnostics_collect(state: State<'_, ShellState>) -> Result<Value, String> {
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


// â”€â”€â”€ Source Browser Cloudflare Capture Command â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[tauri::command]
pub(crate) async fn desktop_notify(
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
pub(crate) async fn desktop_open_oauth_popup(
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
pub(crate) async fn desktop_source_open_browser(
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

