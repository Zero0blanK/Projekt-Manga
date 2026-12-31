//! External URL validation, secondary/OAuth popup windows, native app menu, and system tray.

use crate::app_lock;
use crate::bridge::build_bridge_init_script;
use crate::state::ShellState;
use pm_server::DESKTOP_COOKIE;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use url::Url;

pub(crate) fn is_allowed_external_url(url_str: &str) -> Option<Url> {
    let parsed = Url::parse(url_str).ok()?;
    match parsed.scheme() {
        "http" | "https" | "mailto" => Some(parsed),
        _ => None,
    }
}

pub(crate) fn check_rate_limit(timestamps: &mut VecDeque<Instant>, now: Instant, limit: usize, window: Duration) -> bool {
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

pub(crate) fn open_external_url(url_str: &str) {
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

pub(crate) fn open_secondary_app_window(app: &AppHandle, target_url: Url, port: u16) {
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
pub(crate) fn schedule_secondary_app_window(app: &AppHandle, target_url: Url, port: u16) {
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
pub(crate) fn schedule_oauth_popup(app: &AppHandle, oauth_url: Url, port: u16) {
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
pub(crate) fn oauth_redirect_hash(nav_url: &Url) -> Option<String> {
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

pub(crate) fn forward_oauth_hash_to_main(app: &AppHandle, hash: String) {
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

pub(crate) fn open_oauth_popup(app: &AppHandle, oauth_url: Url, port: u16) {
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

pub(crate) fn is_allowed_oauth_host(host: &str) -> bool {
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


pub(crate) fn dispatch_renderer_command(app: &AppHandle, cmd: Value) {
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

pub(crate) fn show_or_unlock_main(app: &AppHandle) {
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
pub(crate) fn setup_app_menu(app: &AppHandle) -> tauri::Result<()> {
    use tauri::menu::{PredefinedMenuItem, Submenu};
    let settings_item = MenuItem::with_id(app, "menu-settings", "Settingsâ€¦", true, Some("CmdOrCtrl+,"))?;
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

pub(crate) fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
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

