#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app_lock;
mod archives;
mod bridge;
mod commands;
mod notifications;
mod prefs;
mod source_browser;
mod state;
mod updater;
mod windows;

use app_lock::AppLockManager;
use bridge::build_bridge_init_script;
use commands::*;
use pm_server::{bind_server_with_handle, ServerConfig, DESKTOP_COOKIE};
use prefs::{
    apply_os_autostart, load_prefs, restorable_bounds, save_prefs, LogBuffer, WindowBounds,
};
use serde_json::json;
use state::{
    acquire_single_instance_lock, default_desktop_root_dir, detect_dev_server_data_dir,
    find_cli_archive_args, find_electron_root, resolve_desktop_prefs_dir, resolve_sandbox_bin,
    resolve_storage_dirs_for, resolve_web_spa_dir, startup_error, try_activate_existing_instance,
    write_instance_file, ShellState, PREFERRED_PORT,
};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use updater::DesktopUpdater;
use url::Url;
#[cfg(target_os = "macos")]
use windows::setup_app_menu;
use windows::{
    dispatch_renderer_command, is_allowed_external_url, is_allowed_oauth_host, open_external_url,
    schedule_oauth_popup, schedule_secondary_app_window, setup_tray, show_or_unlock_main,
};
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
    use crate::prefs::DesktopPrefs;
    use crate::windows::{check_rate_limit, oauth_redirect_hash};
    use std::collections::VecDeque;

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
