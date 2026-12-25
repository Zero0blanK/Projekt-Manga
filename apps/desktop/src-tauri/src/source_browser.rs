//! Source browser window for passing Cloudflare / login checks with automatic cookie capture.
//! On Windows (WebView2), reads HttpOnly cookies via `ICoreWebView2_2::CookieManager` and saves
//! them to the embedded `pm-server` session store automatically.

use pm_server::db;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tokio::sync::oneshot;
use url::Url;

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

    let (source_name, base_url) = match spec {
        Some(s) => (s.name, s.base_url),
        None if source_id.starts_with("suwayomi-") || source_id.starts_with("aniyomi-") => {
            match lookup_engine_source(server, &source_id).await {
                Some(pair) => pair,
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

    let label = format!(
        "source-{}",
        source_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .collect::<String>()
    );
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.show();
        let _ = existing.set_focus();
        return json!({
            "success": true,
            "message": "Focused existing source browser window.",
            "data": { "saved": false, "passed": false, "cookieCount": 0, "message": "Window already open." }
        });
    }

    let visible = show_window || !close_when_passed;
    let isolated_profile_dir = db_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("source-browser-profile");
    let _ = std::fs::create_dir_all(&isolated_profile_dir);
    let win = match WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(parsed.clone()))
        .title(format!("{} — Browser Check", source_name))
        .data_directory(isolated_profile_dir)
        .inner_size(1040.0, 760.0)
        .visible(visible)
        .on_navigation(|url| is_public_web_url(url))
        .build()
    {
        Ok(w) => w,
        Err(e) => {
            return json!({
                "success": false,
                "message": format!("Could not open source browser window: {e}"),
            });
        }
    };

    let (closed_tx, mut closed_rx) = oneshot::channel::<()>();
    let closed_cell = Arc::new(std::sync::Mutex::new(Some(closed_tx)));
    let closed_cb = Arc::clone(&closed_cell);
    win.on_window_event(move |event| {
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
        let (cookies, real_ua) = extract_webview2_session(&win, base_url.clone()).await;
        if real_ua.is_some() {
            captured_ua = real_ua;
        }
        if !cookies.is_empty() {
            let has_cf = cookies
                .iter()
                .any(|c| c.get("name").and_then(|v| v.as_str()).is_some_and(|n| n.eq_ignore_ascii_case("cf_clearance")));
            latest_cookies = cookies;
            let title_now = win.title().unwrap_or_default();
            if has_cf && !is_challenge_title(&title_now) {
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

    json!({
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
    })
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
}
