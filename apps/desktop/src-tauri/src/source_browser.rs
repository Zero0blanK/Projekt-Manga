//! Source browser window for passing Cloudflare / login checks with automatic cookie capture.
//! On Windows (WebView2), reads HttpOnly cookies via `ICoreWebView2_2::CookieManager` and saves
//! them to the embedded `pm-server` session store automatically.

use pm_server::db;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tokio::sync::{broadcast, oneshot};
use url::Url;

const PASSED_WITHOUT_CLEARANCE_MS: u64 = 3_000;

fn in_flight_captures() -> &'static Mutex<HashMap<String, broadcast::Sender<Value>>> {
    static MAP: OnceLock<Mutex<HashMap<String, broadcast::Sender<Value>>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn source_profile_key(source_id: &str) -> String {
    let digest = Sha256::digest(source_id.as_bytes());
    digest.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn cookie_matches_allowed_hosts(cookie_domain: &str, allowed_hosts: &[String]) -> bool {
    let dom = cookie_domain.trim_start_matches('.').to_ascii_lowercase();
    if dom.is_empty() {
        return false;
    }
    allowed_hosts.iter().any(|h| {
        let host = h.trim_start_matches('.').to_ascii_lowercase();
        !host.is_empty()
            && (host == dom
                || host.ends_with(&format!(".{dom}"))
                || dom.ends_with(&format!(".{host}")))
    })
}

fn is_public_web_url(url: &Url) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    match url.host() {
        Some(url::Host::Ipv4(v4)) => !pm_server::ssrf::is_disallowed_ip(v4.into()),
        Some(url::Host::Ipv6(v6)) => !pm_server::ssrf::is_disallowed_ip(v6.into()),
        Some(url::Host::Domain(domain)) => {
            let lower = domain.trim_end_matches('.').to_ascii_lowercase();
            lower.contains('.')
                && lower != "localhost"
                && !lower.ends_with(".localhost")
                && !lower.ends_with(".local")
        }
        None => false,
    }
}

#[cfg(target_os = "windows")]
unsafe fn pwstr_to_string_and_free(ptr: windows::core::PWSTR) -> Option<String> {
    #[link(name = "ole32")]
    extern "system" {
        fn CoTaskMemFree(pv: *const core::ffi::c_void);
    }
    if ptr.is_null() {
        return None;
    }
    let out = ptr.to_string().ok();
    CoTaskMemFree(ptr.0 as *const core::ffi::c_void);
    out
}

const FALLBACK_WEBVIEW_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";

#[cfg(target_os = "windows")]
async fn extract_webview2_session(
    win: &tauri::WebviewWindow,
    target_url: String,
) -> (Vec<Value>, Option<String>) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2CookieList, ICoreWebView2Settings2, ICoreWebView2_2,
    };
    use webview2_com::GetCookiesCompletedHandler;
    use windows::core::{Interface, BOOL, HSTRING, PWSTR};

    let (tx, rx) = oneshot::channel::<(Vec<Value>, Option<String>)>();
    let tx_arc = Arc::new(std::sync::Mutex::new(Some(tx)));

    let res = win.with_webview(move |webview| unsafe {
        let controller = webview.controller();
        let Ok(core) = controller.CoreWebView2() else {
            return;
        };
        let real_ua = core
            .Settings()
            .ok()
            .and_then(|s| s.cast::<ICoreWebView2Settings2>().ok())
            .and_then(|s2| {
                let mut ua_p = PWSTR::null();
                s2.UserAgent(&mut ua_p).ok()?;
                pwstr_to_string_and_free(ua_p)
            })
            .filter(|s| !s.trim().is_empty());
        let Ok(core2) = core.cast::<ICoreWebView2_2>() else {
            return;
        };
        let Ok(manager) = core2.CookieManager() else {
            return;
        };
        let uri = HSTRING::from(target_url.as_str());
        let tx_inner = Arc::clone(&tx_arc);
        let handler = GetCookiesCompletedHandler::create(Box::new(
            move |_hr, list: Option<ICoreWebView2CookieList>| {
                let mut out = Vec::new();
                if let Some(cookie_list) = list {
                    let mut count = 0u32;
                    let _ = cookie_list.Count(&mut count);
                    for idx in 0..count {
                        if let Ok(c) = cookie_list.GetValueAtIndex(idx) {
                            let mut name_p = PWSTR::null();
                            let mut val_p = PWSTR::null();
                            let mut dom_p = PWSTR::null();
                            let mut path_p = PWSTR::null();
                            let mut expires = -1.0_f64;
                            let mut is_session = BOOL(0);
                            let mut is_http_only = BOOL(0);
                            let mut is_secure = BOOL(0);
                            let _ = c.Name(&mut name_p);
                            let _ = c.Value(&mut val_p);
                            let _ = c.Domain(&mut dom_p);
                            let _ = c.Path(&mut path_p);
                            let _ = c.Expires(&mut expires);
                            let _ = c.IsSession(&mut is_session);
                            let _ = c.IsHttpOnly(&mut is_http_only);
                            let _ = c.IsSecure(&mut is_secure);
                            let name = pwstr_to_string_and_free(name_p).unwrap_or_default();
                            let value = pwstr_to_string_and_free(val_p).unwrap_or_default();
                            let raw_domain = pwstr_to_string_and_free(dom_p).unwrap_or_default();
                            let path = pwstr_to_string_and_free(path_p)
                                .unwrap_or_else(|| "/".to_string());
                            let host_only = !raw_domain.starts_with('.');
                            let domain = raw_domain.trim_start_matches('.').to_ascii_lowercase();
                            let expires_val = if is_session.as_bool() || !expires.is_finite() || expires <= 0.0 {
                                Value::Null
                            } else {
                                json!(expires.floor())
                            };
                            if !name.is_empty() && !domain.is_empty() {
                                out.push(json!({
                                    "name": name,
                                    "value": value,
                                    "domain": domain,
                                    "hostOnly": host_only,
                                    "path": path,
                                    "expires": expires_val,
                                    "httpOnly": is_http_only.as_bool(),
                                    "secure": is_secure.as_bool(),
                                }));
                            }
                        }
                    }
                }
                if let Some(sender) = tx_inner.lock().unwrap().take() {
                    let _ = sender.send((out, real_ua.clone()));
                }
                Ok(())
            },
        ));
        let _ = manager.GetCookies(&uri, &handler);
    });

    if res.is_err() {
        return (vec![], None);
    }
    tokio::time::timeout(std::time::Duration::from_secs(3), rx)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default()
}

#[cfg(not(target_os = "windows"))]
async fn extract_webview2_session(
    _win: &tauri::WebviewWindow,
    _target_url: String,
) -> (Vec<Value>, Option<String>) {
    (vec![], None)
}

fn is_challenge_title(title: &str) -> bool {
    let lower = title.to_ascii_lowercase();
    [
        "just a moment",
        "attention required",
        "checking your browser",
        "checking if the site connection is secure",
        "one more step",
        "verify you are human",
        "verifying you are human",
        "human verification",
        "ddos-guard",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn local_client() -> Result<reqwest::Client, reqwest::Error> {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
}

async fn lookup_engine_source(
    server: &pm_server::ServerHandle,
    source_id: &str,
) -> Option<(String, String)> {
    let port = server.port;
    let client = local_client().ok()?;
    let resp = client
        .get(format!("http://127.0.0.1:{port}/api/source/sources"))
        .header(pm_server::DESKTOP_HEADER, &server.activate_token)
        .send()
        .await
        .ok()?;
    let body: Value = resp.json().await.ok()?;
    let arr = body.get("data").and_then(|v| v.as_array())?;
    for row in arr {
        if row.get("id").and_then(|v| v.as_str()) == Some(source_id) {
            let name = row.get("name").and_then(|v| v.as_str()).unwrap_or(source_id).to_string();
            let base = row.get("base_url").and_then(|v| v.as_str())?.to_string();
            if !base.is_empty() {
                return Some((name, base));
            }
        }
    }
    None
}

pub async fn open_and_capture(
    app: AppHandle,
    db_path: &Path,
    server: &pm_server::ServerHandle,
    source_id: String,
    close_when_passed: bool,
    show_window: bool,
) -> Value {
    let db_p = db_path.to_path_buf();
    let sid = source_id.clone();
    let spec = tokio::task::spawn_blocking(move || -> Option<pm_server::sandbox_pool::InstalledSourceSpec> {
        let conn = db::open_db(&db_p).ok()?;
        db::get_source_spec(&conn, &sid).ok()?
    })
    .await
    .ok()
    .flatten();

    let (source_name, base_url, mut allowed_hosts) = match spec {
        Some(s) => (s.name, s.base_url, s.allowed_hosts),
        None if source_id.starts_with("suwayomi-") || source_id.starts_with("aniyomi-") => {
            match lookup_engine_source(server, &source_id).await {
                Some((name, url)) => (name, url, vec![]),
                None => {
                    return json!({
                        "success": false,
                        "message": format!("Engine source \"{source_id}\" is not available."),
                    });
                }
            }
        }
        None => {
            return json!({
                "success": false,
                "message": format!("Source \"{source_id}\" is not installed."),
            });
        }
    };

    let Ok(parsed) = Url::parse(&base_url) else {
        return json!({
            "success": false,
            "message": "Source has an invalid base URL.",
        });
    };
    if !is_public_web_url(&parsed) {
        return json!({
            "success": false,
            "message": "Source base URL is not a public web address.",
        });
    }
    if let Some(host) = parsed.host_str() {
        if !allowed_hosts.iter().any(|h| h.eq_ignore_ascii_case(host)) {
            allowed_hosts.push(host.to_ascii_lowercase());
        }
    }

    let label = format!("source-{}", source_profile_key(&source_id));

    // Deduplicate concurrent capture calls for the same source: await the in-flight capture
    // instead of returning a stub "Window already open." error.
    let existing_rx = {
        let mut map = in_flight_captures().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = map.get(&source_id) {
            Some(tx.subscribe())
        } else {
            let (tx, _) = broadcast::channel(4);
            map.insert(source_id.clone(), tx);
            None
        }
    };
    if let Some(mut rx) = existing_rx {
        let locked = app
            .try_state::<crate::ShellState>()
            .is_some_and(|s| s.lock.is_locked());
        if show_window && !locked {
            if let Some(existing) = app.get_webview_window(&label) {
                let _ = existing.show();
                let _ = existing.set_focus();
            }
        }
        return match rx.recv().await {
            Ok(result) => result,
            Err(_) => json!({
                "success": false,
                "message": "The source browser window closed before completing.",
            }),
        };
    }

    struct InFlightGuard {
        source_id: String,
        result: Option<Value>,
    }
    impl Drop for InFlightGuard {
        fn drop(&mut self) {
            if let Some(tx) = in_flight_captures().lock().unwrap().remove(&self.source_id) {
                if let Some(res) = self.result.take() {
                    let _ = tx.send(res);
                }
            }
        }
    }
    let mut guard = InFlightGuard {
        source_id: source_id.clone(),
        result: None,
    };

    if app
        .try_state::<crate::ShellState>()
        .is_some_and(|s| s.lock.is_locked())
    {
        let res = json!({
            "success": false,
            "message": "App is locked",
            "code": "APP_LOCKED",
        });
        guard.result = Some(res.clone());
        return res;
    }

    let visible = show_window || !close_when_passed;
    let capture_hidden = app
        .try_state::<crate::ShellState>()
        .map(|s| s.prefs.lock().unwrap_or_else(|e| e.into_inner()).capture_hidden)
        .unwrap_or(false);
    let isolated_profile_dir = db_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("source-browser-profiles")
        .join(source_profile_key(&source_id));
    let _ = std::fs::create_dir_all(&isolated_profile_dir);
    let win = match WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(parsed.clone()))
        .title(format!("{} — Browser Check", source_name))
        .data_directory(isolated_profile_dir)
        .inner_size(1040.0, 760.0)
        .min_inner_size(360.0, 420.0)
        .center()
        .focused(visible)
        .content_protected(capture_hidden)
        .visible(visible)
        .on_navigation(|url| is_public_web_url(url))
        .build()
    {
        Ok(w) => w,
        Err(e) => {
            let res = json!({
                "success": false,
                "message": format!("Could not open source browser window: {e}"),
            });
            guard.result = Some(res.clone());
            return res;
        }
    };

    let (closed_tx, mut closed_rx) = oneshot::channel::<()>();
    let closed_cell = Arc::new(std::sync::Mutex::new(Some(closed_tx)));
    let closed_cb = Arc::clone(&closed_cell);
    let return_app = app.clone();
    win.on_window_event(move |event| {
        // Leave background checks and users who switched apps alone.
        if visible
            && matches!(event, WindowEvent::CloseRequested { .. })
            && return_app
                .get_webview_window(&label)
                .is_some_and(|w| w.is_focused().unwrap_or(false))
        {
            if let Some(main) = return_app.get_webview_window("main") {
                if main.is_visible().unwrap_or(false) && !main.is_minimized().unwrap_or(true) {
                    let _ = main.set_focus();
                }
            }
        }
        if matches!(event, WindowEvent::Destroyed | WindowEvent::CloseRequested { .. }) {
            if let Some(tx) = closed_cb.lock().unwrap().take() {
                let _ = tx.send(());
            }
        }
    });

    let mut latest_cookies: Vec<Value> = Vec::new();
    let mut captured_ua: Option<String> = None;
    let mut passed = false;
    let start = std::time::Instant::now();
    let mut non_challenge_since: Option<std::time::Instant> = None;
    let max_wait = if close_when_passed && !show_window {
        std::time::Duration::from_secs(30)
    } else {
        std::time::Duration::from_secs(600)
    };

    loop {
        if closed_rx.try_recv().is_ok() {
            break;
        }
        if start.elapsed() >= max_wait {
            let _ = win.close();
            break;
        }
        let (raw_cookies, real_ua) = extract_webview2_session(&win, base_url.clone()).await;
        if real_ua.is_some() {
            captured_ua = real_ua;
        }
        let cookies: Vec<Value> = raw_cookies
            .into_iter()
            .filter(|c| {
                c.get("domain")
                    .and_then(|v| v.as_str())
                    .is_some_and(|dom| cookie_matches_allowed_hosts(dom, &allowed_hosts))
            })
            .collect();
        let title_now = win.title().unwrap_or_default();
        let clean_title = !title_now.trim().is_empty()
            && !title_now.contains("— Browser Check")
            && !is_challenge_title(&title_now);
        if clean_title {
            non_challenge_since.get_or_insert_with(std::time::Instant::now);
        } else {
            non_challenge_since = None;
        }
        if !cookies.is_empty() {
            let has_cf = cookies
                .iter()
                .any(|c| c.get("name").and_then(|v| v.as_str()).is_some_and(|n| n.eq_ignore_ascii_case("cf_clearance")));
            latest_cookies = cookies;
            let settled_without_cf = non_challenge_since
                .is_some_and(|t| t.elapsed() >= std::time::Duration::from_millis(PASSED_WITHOUT_CLEARANCE_MS));
            if (has_cf && !is_challenge_title(&title_now)) || settled_without_cf {
                passed = true;
                if close_when_passed {
                    let _ = win.close();
                    break;
                }
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    }

    let cookie_count = latest_cookies.len();
    let mut saved = false;
    if cookie_count > 0 {
        let port = server.port;
        let mut save_url = Url::parse(&format!("http://127.0.0.1:{port}/api/source"))
            .expect("valid loopback source URL");
        save_url.path_segments_mut().expect("HTTP URL supports paths")
            .extend([source_id.as_str(), "browser-session"]);
        let ua = captured_ua.as_deref().unwrap_or(FALLBACK_WEBVIEW_UA);
        if let Ok(client) = local_client() {
            if let Ok(resp) = client
                .put(save_url)
                .header(pm_server::DESKTOP_HEADER, &server.activate_token)
                .json(&json!({
                    "userAgent": ua,
                    "cookies": latest_cookies,
                }))
                .send()
                .await
            {
                saved = resp.status().is_success();
            }
        }
    }

    let final_result = json!({
        "success": true,
        "message": if saved { "Saved browser session cookies." } else { "Source browser closed." },
        "data": {
            "saved": saved,
            "passed": passed || saved,
            "cookieCount": cookie_count,
            "message": if saved {
                format!("Saved {cookie_count} session cookie(s) for {}.", source_name)
            } else {
                "No session cookies were captured.".to_string()
            }
        }
    });
    guard.result = Some(final_result.clone());
    final_result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_web_url_guard_blocks_loopback_ipv6_private_creds_and_non_http() {
        for good in [
            "https://mangadex.org/title/123",
            "http://example.com/",
            "https://1.1.1.1/",
        ] {
            assert!(
                is_public_web_url(&Url::parse(good).unwrap()),
                "should allow {good}"
            );
        }

        for bad in [
            "http://127.0.0.1:42100/",
            "http://[::1]/",
            "http://[::ffff:127.0.0.1]/",
            "http://[fe80::1]/",
            "http://169.254.169.254/latest/meta-data",
            "http://10.0.0.1/",
            "http://localhost/",
            "http://localhost./",
            "http://sub.localhost/",
            "http://printer.local/",
            "https://user:pass@mangadex.org/",
            "file:///etc/passwd",
            "javascript:alert(1)",
        ] {
            assert!(
                !is_public_web_url(&Url::parse(bad).unwrap()),
                "should block {bad}"
            );
        }
    }

    #[test]
    fn allowed_hosts_cookie_filtering_and_per_source_profile_keys() {
        let allowed = vec!["mangadex.org".to_string(), "api.mangadex.org".to_string()];
        assert!(cookie_matches_allowed_hosts("mangadex.org", &allowed));
        assert!(cookie_matches_allowed_hosts(".mangadex.org", &allowed));
        assert!(cookie_matches_allowed_hosts("uploads.mangadex.org", &allowed));
        assert!(!cookie_matches_allowed_hosts("evil-mangadex.org", &allowed));
        assert!(!cookie_matches_allowed_hosts("doubleclick.net", &allowed));
        assert_ne!(source_profile_key("source-a"), source_profile_key("source-b"));
    }
}
