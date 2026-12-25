//! Full Electron-parity App PIN Lock + exponential backoff + idle auto-lock.

use pm_server::crypto;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

const PIN_MIN: usize = 6;
const PIN_MIN_EXISTING: usize = 4;
const PIN_MAX: usize = 64;
const IDLE_CHOICES: &[u64] = &[0, 1, 5, 15, 30, 60];
const FREE_ATTEMPTS: u32 = 5;
const FIRST_WAIT_MS: u64 = 30_000;
const MAX_WAIT_MS: u64 = 15 * 60_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredLock {
    hash: String,
    idle_minutes: u64,
    #[serde(default)]
    failures: u32,
    #[serde(default)]
    wait_until_ms: u64,
}

pub struct AppLockManager {
    data_dir: PathBuf,
    inner: Mutex<LockInner>,
    server_locked: Mutex<Option<Arc<AtomicBool>>>,
}

impl AppLockManager {
    pub fn bind_server_flag(&self, flag: Arc<AtomicBool>) {
        let locked = self.is_locked();
        flag.store(locked, Ordering::Release);
        if let Ok(mut slot) = self.server_locked.lock() {
            *slot = Some(flag);
        }
    }

    fn sync_server_flag(&self, locked: bool) {
        if let Ok(slot) = self.server_locked.lock() {
            if let Some(ref flag) = *slot {
                flag.store(locked, Ordering::Release);
            }
        }
    }
}

struct LockInner {
    config: Option<StoredLock>,
    locked: bool,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn lock_file(data_dir: &Path) -> PathBuf {
    data_dir.join("app-lock-v2.json")
}

fn load_config(data_dir: &Path) -> Result<Option<StoredLock>, String> {
    let raw = match std::fs::read_to_string(lock_file(data_dir)) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("The app lock settings could not be read. Restore the settings file from a backup before starting.".into()),
    };
    let decrypted = crypto::decrypt_secret(data_dir, raw.trim())
        .map_err(|_| "The app lock settings could not be decrypted. Restore the original settings and key before starting.")?;
    let config: StoredLock = serde_json::from_str(&decrypted)
        .map_err(|_| "The app lock settings are invalid. Restore the settings file from a backup before starting.")?;
    if config.hash.is_empty() || !IDLE_CHOICES.contains(&config.idle_minutes) {
        return Err("The app lock settings are invalid. Restore the settings file from a backup before starting.".into());
    }
    Ok(Some(config))
}

fn save_config(data_dir: &Path, cfg: Option<&StoredLock>) -> Result<(), String> {
    let path = lock_file(data_dir);
    let Some(c) = cfg else {
        return match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("Remove app lock settings: {error}")),
        };
    };
    let json_str = serde_json::to_string(c).map_err(|e| format!("Serialize lock: {e}"))?;
    let enc = crypto::encrypt_secret(data_dir, &json_str)?;
    std::fs::create_dir_all(data_dir).map_err(|e| format!("Create app lock directory: {e}"))?;
    let temp = path.with_extension(format!("{}.tmp", pm_server::db::new_id()));
    let result = std::fs::write(&temp, enc).and_then(|()| std::fs::rename(&temp, &path));
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result.map_err(|e| format!("Write lock file: {e}"))
}

impl AppLockManager {
    pub fn new(data_dir: PathBuf, electron_root: Option<&Path>) -> Result<Self, String> {
        let cfg = load_config(&data_dir)?;
        if cfg.is_none() {
            if let Some(root) = electron_root {
                match std::fs::symlink_metadata(root.join("app-lock.json")) {
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    _ => return Err("The Electron app lock is still configured. Open the previous version with this profile, unlock it and turn off App Lock. Then start this version and re-enable App Lock in Settings.".into()),
                }
            }
        }
        let starts_locked = cfg.is_some();
        Ok(Self {
            data_dir,
            inner: Mutex::new(LockInner {
                config: cfg,
                locked: starts_locked,
            }),
            server_locked: Mutex::new(None),
        })
    }

    pub fn state_json(&self) -> Value {
        let g = self.inner.lock().unwrap();
        json!({
            "enabled": g.config.is_some(),
            "idleMinutes": g.config.as_ref().map(|c| c.idle_minutes).unwrap_or(0),
            "locked": g.locked,
        })
    }

    pub fn is_locked(&self) -> bool {
        self.inner.lock().unwrap().locked
    }

    pub fn idle_minutes(&self) -> u64 {
        self.inner
            .lock()
            .unwrap()
            .config
            .as_ref()
            .map(|c| c.idle_minutes)
            .unwrap_or(0)
    }

    fn verify_pin_locked(&self, g: &mut LockInner, pin: &str) -> Result<bool, String> {
        let Some(ref mut cfg) = g.config else {
            return Ok(false);
        };
        let now = now_ms();
        if cfg.wait_until_ms > now {
            let secs = (cfg.wait_until_ms - now).div_ceil(1000);
            return Err(format!("Too many attempts. Try again in {secs} s."));
        }
        let ok = pin.len() >= PIN_MIN_EXISTING
            && pin.len() <= PIN_MAX
            && crypto::verify_password(pin, &cfg.hash);
        if ok {
            cfg.failures = 0;
            cfg.wait_until_ms = 0;
        } else {
            cfg.failures = cfg.failures.saturating_add(1);
            if cfg.failures >= FREE_ATTEMPTS {
                let shift = (cfg.failures - FREE_ATTEMPTS).min(10);
                let wait = FIRST_WAIT_MS.saturating_mul(1u64 << shift).min(MAX_WAIT_MS);
                cfg.wait_until_ms = now.saturating_add(wait);
            }
        }
        save_config(&self.data_dir, Some(cfg))?;
        Ok(ok)
    }

    pub fn set_lock(
        &self,
        current_pin: Option<&str>,
        new_pin: &str,
        idle_minutes: u64,
    ) -> Result<Value, String> {
        if new_pin.len() < PIN_MIN || new_pin.len() > PIN_MAX {
            return Err(format!(
                "The PIN or password must be {PIN_MIN}–{PIN_MAX} characters."
            ));
        }
        if !IDLE_CHOICES.contains(&idle_minutes) {
            return Err("Choose how long the app may be idle before it locks.".to_string());
        }
        let mut g = self.inner.lock().unwrap();
        if g.config.is_some() {
            let cur = current_pin.unwrap_or("");
            if !self.verify_pin_locked(&mut g, cur)? {
                return Err("The current PIN is wrong.".to_string());
            }
        }
        let next = StoredLock {
            hash: crypto::hash_password(new_pin),
            idle_minutes,
            failures: 0,
            wait_until_ms: 0,
        };
        save_config(&self.data_dir, Some(&next))?;
        g.config = Some(next);
        Ok(json!({
            "enabled": true,
            "idleMinutes": idle_minutes,
            "locked": g.locked,
        }))
    }

    pub fn clear_lock(&self, current_pin: &str) -> Result<Value, String> {
        let mut g = self.inner.lock().unwrap();
        if g.config.is_none() {
            return Ok(json!({ "enabled": false, "idleMinutes": 0, "locked": false }));
        }
        if !self.verify_pin_locked(&mut g, current_pin)? {
            return Err("The current PIN is wrong.".to_string());
        }
        save_config(&self.data_dir, None)?;
        g.config = None;
        g.locked = false;
        self.sync_server_flag(false);
        Ok(json!({ "enabled": false, "idleMinutes": 0, "locked": false }))
    }

    pub fn lock_now(&self, app: &AppHandle) -> Value {
        {
            let mut g = self.inner.lock().unwrap();
            if g.config.is_none() {
                return json!({ "enabled": false, "idleMinutes": 0, "locked": false });
            }
            g.locked = true;
        }
        self.sync_server_flag(true);
        if let Some(main_win) = app.get_webview_window("main") {
            let _ = main_win.hide();
        }
        show_lock_window(app);
        self.state_json()
    }

    pub fn unlock(&self, app: &AppHandle, pin: &str) -> Value {
        let res = {
            let mut g = self.inner.lock().unwrap();
            match self.verify_pin_locked(&mut g, pin) {
                Ok(true) => {
                    g.locked = false;
                    Ok(())
                }
                Ok(false) => Err("Incorrect PIN or password.".to_string()),
                Err(msg) => Err(msg),
            }
        };
        match res {
            Ok(()) => {
                self.sync_server_flag(false);
                if let Some(lw) = app.get_webview_window("lock") {
                    let _ = lw.close();
                }
                if let Some(main_win) = app.get_webview_window("main") {
                    let _ = main_win.show();
                    let _ = main_win.unminimize();
                    let _ = main_win.set_focus();
                }
                json!({ "ok": true, "message": "" })
            }
            Err(msg) => json!({ "ok": false, "message": msg }),
        }
    }
}

#[cfg(test)]
mod upgrade_tests {
    use super::*;

    #[test]
    fn unreadable_or_legacy_locks_require_recovery_before_startup() {
        let root = std::env::temp_dir().join(format!("pm-lock-upgrade-{}", pm_server::db::new_id()));
        std::fs::create_dir(&root).unwrap();
        assert!(!AppLockManager::new(root.clone(), Some(&root)).unwrap().is_locked());
        let legacy = root.join("app-lock.json");
        std::fs::write(&legacy, "{}").unwrap();
        assert!(AppLockManager::new(root.clone(), Some(&root)).err().unwrap().contains("previous version"));
        assert_eq!(std::fs::read_to_string(&legacy).unwrap(), "{}");
        std::fs::remove_file(&legacy).unwrap();
        std::fs::write(lock_file(&root), "unreadable").unwrap();
        assert!(AppLockManager::new(root.clone(), Some(&root)).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
}

pub fn show_lock_window(app: &AppHandle) {
    if let Some(existing) = app.get_webview_window("lock") {
        let _ = existing.show();
        let _ = existing.set_focus();
        return;
    }
    let html = r#"<!doctype html><html><head><meta charset="utf-8"><title>Projekt Manga is locked</title>
<style>
  html,body{height:100%;margin:0;background:#131720;color:#eef2f8;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif;}
  body{display:flex;align-items:center;justify-content:center;}
  form{display:flex;flex-direction:column;gap:.75rem;width:16rem;text-align:center;}
  h1{font-size:1.05rem;font-weight:600;margin:0;}
  input{background:#1c2230;border:1px solid #2a3142;color:inherit;border-radius:.5rem;padding:.6rem .8rem;font-size:1rem;text-align:center;}
  button{background:#23a7e0;color:#0b1220;border:0;padding:.55rem;border-radius:999px;font-weight:600;cursor:pointer;}
  p{color:#e88;min-height:1.5em;margin:0;font-size:.85rem;}
</style></head><body>
<form id="f"><h1>Projekt Manga is locked</h1>
<input id="pin" type="password" autocomplete="current-password" aria-label="PIN or password" autofocus>
<button type="submit">Unlock</button><p id="m" role="alert"></p></form>
<script>
  const f=document.getElementById('f'),pin=document.getElementById('pin'),m=document.getElementById('m');
  f.addEventListener('submit',async(e)=>{
    e.preventDefault();m.textContent='';
    const api=window.__TAURI_INTERNALS__||(window.__TAURI__&&window.__TAURI__.core);
    const r=await api.invoke('desktop_lock_unlock',{pin:pin.value});
    pin.value='';
    if(!r||!r.ok){m.textContent=(r&&r.message)||'Wrong PIN';pin.focus();}
  });
</script></body></html>"#;
    let url = format!(
        "data:text/html;charset=utf-8,{}",
        urlencoding_encode(html)
    );
    if let Ok(parsed) = url::Url::parse(&url) {
        if let Ok(win) = WebviewWindowBuilder::new(app, "lock", WebviewUrl::External(parsed))
            .title("Projekt Manga is locked")
            .inner_size(420.0, 340.0)
            .resizable(false)
            .maximizable(false)
            .on_navigation(|_| false)
            .build()
        {
            let app_clone = app.clone();
            win.on_window_event(move |event| {
                if matches!(event, tauri::WindowEvent::Destroyed) {
                    // Closing the lock prompt while still locked quits cleanly (no hidden zombie).
                    if let Some(shell) = app_clone.try_state::<crate::ShellState>() {
                        if shell.lock.is_locked() {
                            shell.shutdown_and_exit(&app_clone);
                        }
                    }
                }
            });
        }
    }
}

fn urlencoding_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => {
                out.push_str(&format!("%{b:02X}"));
            }
        }
    }
    out
}

/// Returns system idle time in seconds (Windows via `GetLastInputInfo`; 0 on other platforms).
#[cfg(target_os = "windows")]
pub fn system_idle_seconds() -> u64 {
    #[repr(C)]
    struct LastInputInfo {
        cb_size: u32,
        dw_time: u32,
    }
    extern "system" {
        fn GetLastInputInfo(plii: *mut LastInputInfo) -> i32;
        fn GetTickCount() -> u32;
    }
    let mut info = LastInputInfo {
        cb_size: std::mem::size_of::<LastInputInfo>() as u32,
        dw_time: 0,
    };
    unsafe {
        if GetLastInputInfo(&mut info) != 0 {
            let now = GetTickCount();
            let elapsed_ms = now.wrapping_sub(info.dw_time);
            return (elapsed_ms / 1000) as u64;
        }
    }
    0
}

#[cfg(target_os = "macos")]
pub fn system_idle_seconds() -> u64 {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(source_state_id: i32, event_type: u32) -> f64;
    }
    // kCGEventSourceStateCombinedSessionState = 0, kCGAnyInputEventType = u32::MAX
    let secs = unsafe { CGEventSourceSecondsSinceLastEventType(0, u32::MAX) };
    if secs.is_finite() && secs >= 0.0 {
        secs as u64
    } else {
        0
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn system_idle_seconds() -> u64 {
    if let Ok(out) = std::process::Command::new("xprintidle").output() {
        if out.status.success() {
            if let Ok(ms) = String::from_utf8_lossy(&out.stdout).trim().parse::<u64>() {
                return ms / 1000;
            }
        }
    }
    0
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pm-applock-{tag}-{}", pm_server::db::new_id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn pin_validation_lockout_and_server_flag_sync() {
        let dir = tmp_dir("flow");
        let mgr = AppLockManager::new(dir.clone(), None).unwrap();
        let flag = Arc::new(AtomicBool::new(false));
        mgr.bind_server_flag(Arc::clone(&flag));
        assert!(!mgr.is_locked());
        assert!(!flag.load(Ordering::Acquire));

        // Rejects too-short PIN or invalid idle choice.
        assert!(mgr.set_lock(None, "123", 15).is_err());
        assert!(mgr.set_lock(None, "123456", 999).is_err());

        // Enable lock with valid PIN.
        let enabled = mgr.set_lock(None, "secret-pin", 15).unwrap();
        assert_eq!(enabled["enabled"], true);
        assert_eq!(enabled["idleMinutes"], 15);

        // Reloading from disk starts locked and propagates to bound server flag.
        let reloaded = AppLockManager::new(dir.clone(), None).unwrap();
        assert!(reloaded.is_locked());
        let reloaded_flag = Arc::new(AtomicBool::new(false));
        reloaded.bind_server_flag(Arc::clone(&reloaded_flag));
        assert!(reloaded_flag.load(Ordering::Acquire));

        // Wrong PIN rejected and progressive lockout kicks in after FREE_ATTEMPTS failures.
        for _ in 0..FREE_ATTEMPTS {
            let err = reloaded.clear_lock("wrong-pin").unwrap_err();
            assert!(err.contains("wrong"));
        }
        let throttle_err = reloaded.clear_lock("secret-pin").unwrap_err();
        assert!(throttle_err.contains("Too many attempts"));

        // Fresh manager with valid PIN clears lock and resets server flag.
        let dir2 = tmp_dir("clear");
        let mgr2 = AppLockManager::new(dir2.clone(), None).unwrap();
        mgr2.set_lock(None, "my-pin-99", 0).unwrap();
        let reloaded2 = AppLockManager::new(dir2.clone(), None).unwrap();
        let flag2 = Arc::new(AtomicBool::new(false));
        reloaded2.bind_server_flag(Arc::clone(&flag2));
        assert!(flag2.load(Ordering::Acquire));
        let cleared = reloaded2.clear_lock("my-pin-99").unwrap();
        assert_eq!(cleared["enabled"], false);
        assert_eq!(cleared["locked"], false);
        assert!(!flag2.load(Ordering::Acquire));

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&dir2);
    }
}
