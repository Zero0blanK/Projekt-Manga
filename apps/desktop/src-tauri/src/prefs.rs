//! Persisted desktop preferences, window bounds, OS launch-at-login, and ring log buffer.

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WindowBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopPrefs {
    #[serde(default)]
    pub always_on_top: bool,
    #[serde(default)]
    pub capture_hidden: bool,
    #[serde(default = "default_true")]
    pub close_to_tray: bool,
    #[serde(default = "default_true")]
    pub startup_background: bool,
    /// When true (the default), Desktop and Web share the same database, library, extensions,
    /// and UI settings directory. When false, Desktop uses its own isolated storage directory.
    #[serde(default = "default_true")]
    pub share_data_with_web: bool,
    #[serde(default)]
    pub skipped_update_version: Option<String>,
    #[serde(default)]
    pub window_bounds: Option<WindowBounds>,
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            always_on_top: false,
            capture_hidden: false,
            close_to_tray: true,
            startup_background: true,
            share_data_with_web: true,
            skipped_update_version: None,
            window_bounds: None,
        }
    }
}

fn prefs_path(data_dir: &Path) -> PathBuf {
    data_dir.join("desktop-prefs.json")
}

pub fn load_prefs(data_dir: &Path) -> DesktopPrefs {
    if let Ok(raw) = std::fs::read_to_string(prefs_path(data_dir)) {
        if let Ok(p) = serde_json::from_str::<DesktopPrefs>(&raw) {
            return p;
        }
    }
    // One-time seamless migration from legacy Electron preference files if present.
    let mut migrated = DesktopPrefs::default();
    let mut found_any = false;
    if let Ok(raw) = std::fs::read_to_string(data_dir.join("desktop-preferences.json")) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(b) = v.get("closeToTray").and_then(|x| x.as_bool()) {
                migrated.close_to_tray = b;
                found_any = true;
            }
            if let Some(b) = v.get("hideFromCapture").and_then(|x| x.as_bool()) {
                migrated.capture_hidden = b;
                found_any = true;
            }
        }
    }
    if let Ok(raw) = std::fs::read_to_string(data_dir.join("update-preferences.json")) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(ver) = v.get("skippedVersion").and_then(|x| x.as_str()) {
                migrated.skipped_update_version = Some(ver.to_string());
                found_any = true;
            }
        }
    }
    if let Ok(raw) = std::fs::read_to_string(data_dir.join("window-state.json")) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let (Some(x), Some(y), Some(w), Some(h)) = (
                v.get("x").and_then(|n| n.as_i64()),
                v.get("y").and_then(|n| n.as_i64()),
                v.get("width").and_then(|n| n.as_u64()),
                v.get("height").and_then(|n| n.as_u64()),
            ) {
                if w >= 640 && h >= 480 && x.abs() <= 100_000 && y.abs() <= 100_000 {
                    migrated.window_bounds = Some(WindowBounds {
                        x: x as i32,
                        y: y as i32,
                        width: w as u32,
                        height: h as u32,
                        maximized: v.get("maximized").and_then(|b| b.as_bool()).unwrap_or(false),
                    });
                    found_any = true;
                }
            }
        }
    }
    if found_any {
        save_prefs(data_dir, &migrated);
    }
    migrated
}

/// Validates saved bounds against connected monitor work areas (port of Electron's `window-bounds.ts`)
/// so unplugging a secondary display never reopens the window off-screen.
pub fn restorable_bounds(
    saved: &WindowBounds,
    monitors: &[(i32, i32, u32, u32)],
    min_w: u32,
    min_h: u32,
) -> Option<WindowBounds> {
    if monitors.is_empty() || saved.width == 0 || saved.height == 0 {
        return None;
    }
    const GRAB_W: i64 = 120;
    const GRAB_H: i64 = 32;
    let sx = saved.x as i64;
    let sy = saved.y as i64;
    let sw = saved.width as i64;
    let matched = monitors.iter().find(|&&(mx, my, mw, mh)| {
        let mx = mx as i64;
        let my = my as i64;
        let mw = mw as i64;
        let mh = mh as i64;
        let overlap_w = (sx + sw).min(mx + mw) - sx.max(mx);
        let overlap_h = (sy + GRAB_H).min(my + mh) - sy.max(my);
        overlap_w >= GRAB_W.min(sw) && overlap_h >= GRAB_H / 2
    })?;
    let (mx, my, mw, mh) = *matched;
    let width = saved.width.max(min_w).min(mw);
    let height = saved.height.max(min_h).min(mh);
    let max_x = mx.saturating_add(mw.saturating_sub(width) as i32);
    let max_y = my.saturating_add(mh.saturating_sub(height) as i32);
    Some(WindowBounds {
        x: saved.x.clamp(mx, max_x.max(mx)),
        y: saved.y.clamp(my, max_y.max(my)),
        width,
        height,
        maximized: saved.maximized,
    })
}

pub fn save_prefs(data_dir: &Path, prefs: &DesktopPrefs) {
    static SAVE_LOCK: std::sync::OnceLock<Mutex<()>> = std::sync::OnceLock::new();
    let _guard = SAVE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _ = std::fs::create_dir_all(data_dir);
    if let Ok(raw) = serde_json::to_string_pretty(prefs) {
        let tmp = data_dir.join(format!("desktop-prefs.{}.tmp", pm_server::db::new_id()));
        if std::fs::write(&tmp, &raw).is_ok() {
            let target = prefs_path(data_dir);
            let mut renamed = false;
            for _ in 0..3 {
                if std::fs::rename(&tmp, &target).is_ok() {
                    renamed = true;
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(15));
            }
            if !renamed {
                let _ = std::fs::remove_file(&tmp);
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn escape_desktop_exec_arg(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 8);
    for ch in raw.chars() {
        match ch {
            '\\' | '"' | '`' | '$' => {
                out.push('\\');
                out.push(ch);
            }
            '%' => out.push_str("%%"),
            _ => out.push(ch),
        }
    }
    out
}

#[cfg(target_os = "macos")]
fn escape_xml_text(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// Registers or removes OS launch-at-login (`--hidden` background startup).
pub fn apply_os_autostart(enabled: bool) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("Resolve current exe: {e}"))?;
    let exe_str = exe.to_string_lossy().to_string();

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
        const VALUE_NAME: &str = "ProjektManga";
        let status = if enabled {
            let cmd_val = format!("\"{exe_str}\" --hidden");
            std::process::Command::new("reg.exe")
                .args(["add", RUN_KEY, "/v", VALUE_NAME, "/t", "REG_SZ", "/d", &cmd_val, "/f"])
                .creation_flags(CREATE_NO_WINDOW)
                .status()
        } else {
            std::process::Command::new("reg.exe")
                .args(["delete", RUN_KEY, "/v", VALUE_NAME, "/f"])
                .creation_flags(CREATE_NO_WINDOW)
                .status()
        };
        match status {
            Ok(s) if s.success() || !enabled => Ok(()),
            Ok(s) => Err(format!("Registry update exited with code {:?}", s.code())),
            Err(e) => Err(format!("Failed to run reg.exe: {e}")),
        }
    }

    #[cfg(target_os = "linux")]
    {
        let autostart_dir = dirs::config_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("autostart");
        let desktop_file = autostart_dir.join("projekt-manga.desktop");
        if enabled {
            std::fs::create_dir_all(&autostart_dir)
                .map_err(|e| format!("Create autostart dir: {e}"))?;
            let escaped_exe = escape_desktop_exec_arg(&exe_str);
            let content = format!(
                "[Desktop Entry]\nType=Application\nName=Projekt Manga\nExec=\"{escaped_exe}\" --hidden\nX-GNOME-Autostart-enabled=true\n"
            );
            std::fs::write(&desktop_file, content)
                .map_err(|e| format!("Write desktop entry: {e}"))?;
        } else {
            let _ = std::fs::remove_file(&desktop_file);
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        let agents_dir = dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("Library/LaunchAgents");
        let plist = agents_dir.join("com.projektmanga.desktop.plist");
        if enabled {
            std::fs::create_dir_all(&agents_dir).map_err(|e| format!("Create LaunchAgents: {e}"))?;
            let escaped_exe = escape_xml_text(&exe_str);
            let content = format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.projektmanga.desktop</string>
  <key>ProgramArguments</key><array><string>{escaped_exe}</string><string>--hidden</string></array>
  <key>RunAtLoad</key><true/>
</dict></plist>"#
            );
            std::fs::write(&plist, content).map_err(|e| format!("Write plist: {e}"))?;
        } else {
            let _ = std::fs::remove_file(&plist);
        }
        Ok(())
    }
}

/// Queries the actual OS launch-at-login registration state rather than relying solely on saved prefs.
pub fn query_os_autostart() -> Option<bool> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
        const VALUE_NAME: &str = "ProjektManga";
        let out = std::process::Command::new("reg.exe")
            .args(["query", RUN_KEY, "/v", VALUE_NAME])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()?;
        Some(out.status.success())
    }
    #[cfg(target_os = "linux")]
    {
        let desktop_file = dirs::config_dir()?
            .join("autostart")
            .join("projekt-manga.desktop");
        Some(desktop_file.is_file())
    }
    #[cfg(target_os = "macos")]
    {
        let plist = dirs::home_dir()?
            .join("Library/LaunchAgents")
            .join("com.projektmanga.desktop.plist");
        Some(plist.is_file())
    }
}

/// Bounded in-memory ring buffer of recent desktop shell logs for diagnostics.
pub struct LogBuffer {
    lines: Mutex<VecDeque<String>>,
}

impl LogBuffer {
    pub fn new() -> Self {
        Self {
            lines: Mutex::new(VecDeque::with_capacity(250)),
        }
    }

    pub fn push(&self, scope: &str, msg: &str) {
        if let Ok(mut guard) = self.lines.lock() {
            if guard.len() >= 250 {
                guard.pop_front();
            }
            let ts = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
            guard.push_back(format!("[{ts}] [{scope}] {msg}"));
        }
    }

    pub fn snapshot(&self) -> Vec<String> {
        self.lines
            .lock()
            .map(|g| g.iter().cloned().collect())
            .unwrap_or_default()
    }
}
