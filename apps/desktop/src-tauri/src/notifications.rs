//! Native OS desktop notifications for Projekt Manga Desktop (Windows Toast, macOS, Linux).
//!
//! Bypasses WebView `window.Notification` limitations (WebView2 / WKWebView / WebKitGTK)
//! and routes toast clicks back to the main desktop window.

use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

#[cfg(target_os = "windows")]
const APP_AUMID: &str = "com.projektmanga.desktop";
#[cfg(target_os = "windows")]
const APP_DISPLAY_NAME: &str = "Projekt Manga";

const ICON_PNG: &[u8] = include_bytes!("../icons/icon.png");

/// Validates that an optional in-app notification destination is a safe relative route.
pub(crate) fn sanitize_destination(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty()
        || !trimmed.starts_with('/')
        || trimmed.starts_with("//")
        || trimmed.contains('\r')
        || trimmed.contains('\n')
        || trimmed.len() > 256
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// Sanitizes a notification tag for OS APIs (Windows Toast tags are limited to 16 chars).
pub(crate) fn sanitize_tag(raw: Option<&str>) -> Option<String> {
    let cleaned: String = raw?
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(16)
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

pub(crate) fn escape_xml(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c if c.is_control() && c != '\n' && c != '\t' => {}
            c => out.push(c),
        }
    }
    out
}

/// Ensures the bundled app icon exists on disk so OS notification services can display it.
pub(crate) fn ensure_notification_icon(prefs_dir: &Path) -> Option<PathBuf> {
    let path = prefs_dir.join("notification-icon.png");
    if !path.is_file() {
        let _ = std::fs::create_dir_all(prefs_dir);
        if std::fs::write(&path, ICON_PNG).is_err() {
            return None;
        }
    }
    Some(path)
}

fn focus_and_navigate(app: &AppHandle, destination: Option<&str>) {
    let app_handle = app.clone();
    let dest = destination.map(ToString::to_string);
    let _ = app.run_on_main_thread(move || {
        if let Some(state) = app_handle.try_state::<crate::ShellState>() {
            if state.lock.is_locked() {
                crate::app_lock::show_lock_window(&app_handle);
                return;
            }
        }
        if let Some(win) = app_handle.get_webview_window("main") {
            let _ = win.show();
            let _ = win.unminimize();
            let _ = win.set_focus();
            if let Some(ref target) = dest {
                if let Ok(encoded) = serde_json::to_string(target) {
                    let _ = win.eval(&format!(
                        "if (window.location.pathname + window.location.hash !== {encoded}) {{ window.location.assign({encoded}); }}"
                    ));
                }
            }
        }
    });
}

#[cfg(target_os = "windows")]
fn ensure_windows_aumid_registered(icon_path: Option<&Path>) {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };

    fn to_wide_null(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    fn set_sz(hkey: HKEY, name: &str, value: &OsStr) {
        let wname = to_wide_null(OsStr::new(name));
        let wval = to_wide_null(value);
        let bytes = unsafe {
            std::slice::from_raw_parts(wval.as_ptr().cast::<u8>(), wval.len() * std::mem::size_of::<u16>())
        };
        unsafe {
            let _ = RegSetValueExW(
                hkey,
                PCWSTR(wname.as_ptr()),
                Some(0),
                REG_SZ,
                Some(bytes),
            );
        }
    }

    let subkey = to_wide_null(OsStr::new(&format!(
        "Software\\Classes\\AppUserModelId\\{APP_AUMID}"
    )));
    let mut hkey = HKEY::default();
    let status = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            Some(0),
            PCWSTR::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_WRITE,
            None,
            &mut hkey,
            None,
        )
    };
    if status.is_ok() {
        set_sz(hkey, "DisplayName", OsStr::new(APP_DISPLAY_NAME));
        set_sz(hkey, "IconBackgroundColor", OsStr::new("FF111827"));
        if let Some(icon) = icon_path {
            set_sz(hkey, "IconUri", icon.as_os_str());
        }
        unsafe {
            let _ = RegCloseKey(hkey);
        }
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn build_windows_toast_xml(title: &str, body: &str, icon_path: Option<&Path>) -> String {
    let t = escape_xml(title);
    let b = escape_xml(body);
    let image_tag = icon_path
        .and_then(|p| p.to_str())
        .map(|s| {
            let clean = s.strip_prefix(r"\\?\").unwrap_or(s);
            format!(
                r#"<image placement="appLogoOverride" src="{}"/>"#,
                escape_xml(clean)
            )
        })
        .unwrap_or_default();
    format!(
        r#"<toast><visual><binding template="ToastGeneric">{image_tag}<text>{t}</text><text>{b}</text></binding></visual></toast>"#
    )
}

#[cfg(target_os = "windows")]
pub(crate) fn show_native_notification(
    app: AppHandle,
    title: String,
    body: String,
    tag: Option<String>,
    destination: Option<String>,
    icon_path: Option<PathBuf>,
) -> Result<(), String> {
    use windows::core::{HSTRING, IInspectable};
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::Foundation::TypedEventHandler;
    use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};
    use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

    unsafe {
        // S_OK / S_FALSE / RPC_E_CHANGED_MODE are all safe to proceed with.
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }

    ensure_windows_aumid_registered(icon_path.as_deref());

    let xml = build_windows_toast_xml(&title, &body, icon_path.as_deref());
    let doc = XmlDocument::new().map_err(|e| format!("Failed to create toast XML: {e}"))?;
    doc.LoadXml(&HSTRING::from(xml))
        .map_err(|e| format!("Failed to parse toast XML: {e}"))?;

    let toast = ToastNotification::CreateToastNotification(&doc)
        .map_err(|e| format!("Failed to create toast notification: {e}"))?;
    if let Some(clean_tag) = sanitize_tag(tag.as_deref()) {
        let _ = toast.SetTag(&HSTRING::from(clean_tag));
        let _ = toast.SetGroup(&HSTRING::from("projektmanga"));
    }

    let safe_dest = sanitize_destination(destination.as_deref());
    let app_click = app.clone();
    let handler = TypedEventHandler::<ToastNotification, IInspectable>::new(move |_, _| {
        focus_and_navigate(&app_click, safe_dest.as_deref());
        Ok(())
    });
    let _ = toast.Activated(&handler);

    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_AUMID))
        .map_err(|e| format!("Failed to initialize Windows toast notifier: {e}"))?;
    notifier
        .Show(&toast)
        .map_err(|e| format!("Failed to show Windows notification: {e}"))?;
    Ok(())
}

#[cfg(target_os = "macos")]
pub(crate) fn show_native_notification(
    _app: AppHandle,
    title: String,
    body: String,
    _tag: Option<String>,
    _destination: Option<String>,
    _icon_path: Option<PathBuf>,
) -> Result<(), String> {
    let status = std::process::Command::new("osascript")
        .args([
            "-e",
            "on run argv\n  display notification (item 2 of argv) with title (item 1 of argv)\nend run",
            "--",
            &title,
            &body,
        ])
        .status()
        .map_err(|e| format!("Failed to invoke osascript: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("osascript exited with {status}"))
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn show_native_notification(
    _app: AppHandle,
    title: String,
    body: String,
    _tag: Option<String>,
    _destination: Option<String>,
    icon_path: Option<PathBuf>,
) -> Result<(), String> {
    let mut cmd = std::process::Command::new("notify-send");
    cmd.args(["--app-name=Projekt Manga"]);
    if let Some(icon) = icon_path.as_deref().and_then(|p| p.to_str()) {
        cmd.arg(format!("--icon={icon}"));
    }
    let status = cmd
        .arg("--")
        .arg(&title)
        .arg(&body)
        .status()
        .map_err(|e| format!("Failed to invoke notify-send: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("notify-send exited with {status}"))
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub(crate) fn show_native_notification(
    _app: AppHandle,
    _title: String,
    _body: String,
    _tag: Option<String>,
    _destination: Option<String>,
    _icon_path: Option<PathBuf>,
) -> Result<(), String> {
    Err("Desktop notifications are not supported on this platform".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_destination_and_tag() {
        assert_eq!(
            sanitize_destination(Some("/notifications")),
            Some("/notifications".to_string())
        );
        assert_eq!(
            sanitize_destination(Some("/settings#extensions")),
            Some("/settings#extensions".to_string())
        );
        assert_eq!(sanitize_destination(Some("https://evil.example")), None);
        assert_eq!(sanitize_destination(Some("//evil.example")), None);
        assert_eq!(sanitize_destination(Some("/a\nwindow.evil()")), None);

        assert_eq!(
            sanitize_tag(Some("library-update")),
            Some("library-update".to_string())
        );
        assert_eq!(
            sanitize_tag(Some("anime-engine-update-very-long")),
            Some("anime-engine-upd".to_string())
        );
        assert_eq!(sanitize_tag(Some("!!!")), None);
    }

    #[test]
    fn escapes_xml_special_characters() {
        assert_eq!(
            escape_xml(r#"A & B <tag> "quoted" 'single'"#),
            "A &amp; B &lt;tag&gt; &quot;quoted&quot; &apos;single&apos;"
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn builds_valid_windows_toast_xml() {
        let xml = build_windows_toast_xml("New & Hot", "<Ch 12>", Some(Path::new(r"C:\icon.png")));
        assert!(xml.contains("<text>New &amp; Hot</text>"));
        assert!(xml.contains("<text>&lt;Ch 12&gt;</text>"));
        assert!(xml.contains(r#"placement="appLogoOverride""#));
    }
}
