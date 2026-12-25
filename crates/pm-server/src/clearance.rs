//! Local FlareSolverr-compatible Cloudflare clearance bridge for built-in engines
//! (Suwayomi and ProMa-Engines).
//!
//! When an extension hits Cloudflare, the engine sends a FlareSolverr `POST /<token>/v1`
//! request here. The bridge:
//! 1. Records the requested host so `pm-server` knows an upstream failure was a Cloudflare
//!    challenge and returns `CHALLENGE_REQUIRED` to trigger the desktop WebView2 auto-fetch.
//! 2. If the user explicitly enabled an external/managed FlareSolverr or Byparr solver,
//!    forwards the request there first.
//! 3. Otherwise (or if the external solver fails), answers with the unexpired `cf_clearance`
//!    cookies and exact `User-Agent` captured by the desktop app's WebView2 browser session.
//!
//! Listens on `127.0.0.1:0` only under a per-start random 24-byte base64url path token.

use crate::sandbox_pool::StoredCookie;
use axum::extract::{DefaultBodyLimit, Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use url::Url;

const ASKED_WINDOW: Duration = Duration::from_secs(3 * 60);
const MAX_ASKED_ENTRIES: usize = 500;
const MAX_BODY_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone)]
pub struct SiteClearance {
    pub cookies: Vec<StoredCookie>,
    pub user_agent: String,
}

pub type ClearanceLookup = Arc<
    dyn Fn(String) -> Pin<Box<dyn Future<Output = Option<SiteClearance>> + Send>> + Send + Sync,
>;

pub type UpstreamSolverResolver = Arc<
    dyn Fn() -> Pin<Box<dyn Future<Output = Option<(String, u64)>> + Send>> + Send + Sync,
>;

struct RunningServer {
    base_url: String,
    task: JoinHandle<()>,
}

#[derive(Clone)]
struct ServerState {
    token: String,
    asked: Arc<StdMutex<HashMap<String, Instant>>>,
    lookup: Arc<StdRwLock<Option<ClearanceLookup>>>,
    upstream: Arc<StdRwLock<Option<UpstreamSolverResolver>>>,
    http: reqwest::Client,
}

#[derive(Clone)]
pub struct ClearanceServer {
    asked: Arc<StdMutex<HashMap<String, Instant>>>,
    lookup: Arc<StdRwLock<Option<ClearanceLookup>>>,
    upstream: Arc<StdRwLock<Option<UpstreamSolverResolver>>>,
    running: Arc<Mutex<Option<RunningServer>>>,
    http: reqwest::Client,
}

impl ClearanceServer {
    pub fn new(http: reqwest::Client) -> Self {
        Self {
            asked: Arc::new(StdMutex::new(HashMap::new())),
            lookup: Arc::new(StdRwLock::new(None)),
            upstream: Arc::new(StdRwLock::new(None)),
            running: Arc::new(Mutex::new(None)),
            http,
        }
    }

    pub fn set_lookup(&self, lookup: ClearanceLookup) {
        if let Ok(mut guard) = self.lookup.write() {
            *guard = Some(lookup);
        }
    }

    pub fn set_upstream_solver(&self, resolver: UpstreamSolverResolver) {
        if let Ok(mut guard) = self.upstream.write() {
            *guard = Some(resolver);
        }
    }

    /// Starts the loopback clearance server if not already running and returns its base URL
    /// (`http://127.0.0.1:<port>/<token>`), suitable for `flareSolverrUrl`.
    pub async fn start(&self) -> Result<String, String> {
        let mut guard = self.running.lock().await;
        if let Some(ref running) = *guard {
            if !running.task.is_finished() {
                return Ok(running.base_url.clone());
            }
        }

        let mut raw_token = [0u8; 24];
        rand::RngCore::fill_bytes(&mut rand::rng(), &mut raw_token);
        let token = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw_token);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Failed binding clearance server: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Failed reading clearance server address: {e}"))?
            .port();

        let state = ServerState {
            token: token.clone(),
            asked: Arc::clone(&self.asked),
            lookup: Arc::clone(&self.lookup),
            upstream: Arc::clone(&self.upstream),
            http: self.http.clone(),
        };

        let app = Router::new()
            .route("/{token}/v1", post(handle_v1))
            .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
            .with_state(state);

        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base_url = format!("http://127.0.0.1:{port}/{token}");
        *guard = Some(RunningServer {
            base_url: base_url.clone(),
            task,
        });
        Ok(base_url)
    }

    pub async fn stop(&self) {
        if let Some(running) = self.running.lock().await.take() {
            running.task.abort();
        }
    }

    /// Returns whether an engine recently asked this bridge for clearance on `site_url`'s host.
    pub fn engine_asked_for_clearance(&self, site_url: &str) -> bool {
        let Ok(parsed) = Url::parse(site_url) else {
            return false;
        };
        let Some(host) = parsed.host_str() else {
            return false;
        };
        let target = bare_host(host);
        let now = Instant::now();
        let Ok(guard) = self.asked.lock() else {
            return false;
        };
        guard.iter().any(|(asking, at)| {
            now.saturating_duration_since(*at) < ASKED_WINDOW && bare_host(asking) == target
        })
    }
}

fn bare_host(host: &str) -> String {
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    lower.strip_prefix("www.").unwrap_or(&lower).to_string()
}

fn record_asked_host(asked: &Arc<StdMutex<HashMap<String, Instant>>>, host: &str) {
    let now = Instant::now();
    let Ok(mut guard) = asked.lock() else {
        return;
    };
    if guard.len() >= MAX_ASKED_ENTRIES {
        guard.retain(|_, at| now.saturating_duration_since(*at) < ASKED_WINDOW);
        while guard.len() >= MAX_ASKED_ENTRIES {
            if let Some(oldest_key) = guard
                .iter()
                .min_by_key(|(_, at)| *at)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest_key);
            } else {
                break;
            }
        }
    }
    guard.insert(host.trim_end_matches('.').to_ascii_lowercase(), now);
}

fn build_solution(url: &str, clearance: &SiteClearance) -> Value {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let cookies: Vec<Value> = clearance
        .cookies
        .iter()
        .map(|cookie| {
            let clean_domain = cookie.domain.trim().trim_start_matches('.');
            let domain = if cookie.host_only {
                clean_domain.to_string()
            } else {
                format!(".{clean_domain}")
            };
            json!({
                "name": cookie.name,
                "value": cookie.value,
                "domain": domain,
                "path": if cookie.path.is_empty() { "/" } else { cookie.path.as_str() },
                "expires": cookie.expires.map(|e| e as i64).unwrap_or(-1),
                "httpOnly": cookie.http_only,
                "secure": cookie.secure,
            })
        })
        .collect();
    json!({
        "status": "ok",
        "message": "Challenge solved!",
        "startTimestamp": now_ms,
        "endTimestamp": now_ms,
        "version": "projekt-manga",
        "solution": {
            "url": url,
            "status": 200,
            "userAgent": clearance.user_agent,
            "cookies": cookies,
        }
    })
}

async fn handle_v1(
    State(state): State<ServerState>,
    AxumPath(token): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    if token != state.token {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "message": "Not found" })),
        )
            .into_response();
    }

    let Some(url_str) = body.get("url").and_then(|v| v.as_str()) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "status": "error", "message": "Not a FlareSolverr request" })),
        )
            .into_response();
    };
    let Ok(parsed) = Url::parse(url_str) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "status": "error", "message": "Not a FlareSolverr request" })),
        )
            .into_response();
    };
    let Some(host) = parsed.host_str() else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "status": "error", "message": "Not a FlareSolverr request" })),
        )
            .into_response();
    };
    record_asked_host(&state.asked, host);

    // 1. If the user explicitly configured FlareSolverr / Byparr, try it first.
    let upstream_resolver = state.upstream.read().ok().and_then(|g| g.clone());
    if let Some(resolver) = upstream_resolver {
        if let Some((upstream_base, timeout_secs)) = resolver().await {
            let endpoint = format!("{}/v1", upstream_base.trim_end_matches('/'));
            let req_timeout = Duration::from_secs(timeout_secs.clamp(15, 180) + 10);
            if let Ok(resp) = state
                .http
                .post(&endpoint)
                .timeout(req_timeout)
                .json(&body)
                .send()
                .await
            {
                let status = resp.status();
                if let Ok(val) = resp.json::<Value>().await {
                    if status.is_success()
                        && val.get("status").and_then(|v| v.as_str()) == Some("ok")
                    {
                        return (StatusCode::OK, Json(val)).into_response();
                    }
                }
            }
        }
    }

    // 2. Answer from the desktop app's WebView2 saved `cf_clearance` session.
    let lookup_fn = state.lookup.read().ok().and_then(|g| g.clone());
    let clearance = if let Some(lookup) = lookup_fn {
        lookup(url_str.to_string()).await
    } else {
        None
    };

    match clearance {
        Some(c) => (StatusCode::OK, Json(build_solution(url_str, &c))).into_response(),
        None => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({
                "status": "error",
                "message": "No browser check has been passed for this site yet"
            })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn clearance_server_tracks_asked_hosts_and_serves_saved_cookies() {
        let client = crate::ssrf::direct_http_builder().build().unwrap();
        let server = ClearanceServer::new(client.clone());
        let base = server.start().await.expect("start clearance server");

        // Wrong token is rejected with 404.
        let wrong_base = base.rsplit_once('/').unwrap().0;
        let bad = client
            .post(format!("{wrong_base}/wrong-token/v1"))
            .json(&json!({ "cmd": "request.get", "url": "https://www.example.com/manga" }))
            .send()
            .await
            .unwrap();
        assert_eq!(bad.status(), StatusCode::NOT_FOUND);
        assert!(!server.engine_asked_for_clearance("https://example.com"));

        // With no clearance saved, returns 500 and records the host (www-normalized).
        let miss = client
            .post(format!("{base}/v1"))
            .json(&json!({ "cmd": "request.get", "url": "https://www.example.com/manga" }))
            .send()
            .await
            .unwrap();
        assert_eq!(miss.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(server.engine_asked_for_clearance("https://example.com/list"));

        // Attach lookup returning a saved cf_clearance session.
        server.set_lookup(Arc::new(|_url| {
            Box::pin(async {
                Some(SiteClearance {
                    user_agent: "Mozilla/5.0 RealWebView2/135.0".to_string(),
                    cookies: vec![
                        StoredCookie {
                            name: "cf_clearance".to_string(),
                            value: "abc123".to_string(),
                            domain: "example.com".to_string(),
                            path: "/".to_string(),
                            expires: Some(1_900_000_000.0),
                            host_only: false,
                            http_only: true,
                            secure: true,
                        },
                        StoredCookie {
                            name: "host_sid".to_string(),
                            value: "xyz".to_string(),
                            domain: "www.example.com".to_string(),
                            path: "/".to_string(),
                            expires: None,
                            host_only: true,
                            http_only: false,
                            secure: true,
                        },
                    ],
                })
            })
        }));

        let hit = client
            .post(format!("{base}/v1"))
            .json(&json!({ "cmd": "request.get", "url": "https://www.example.com/manga" }))
            .send()
            .await
            .unwrap();
        assert_eq!(hit.status(), StatusCode::OK);
        let body: Value = hit.json().await.unwrap();
        assert_eq!(body["status"], "ok");
        assert_eq!(body["solution"]["userAgent"], "Mozilla/5.0 RealWebView2/135.0");
        assert_eq!(body["solution"]["cookies"][0]["name"], "cf_clearance");
        assert_eq!(body["solution"]["cookies"][0]["domain"], ".example.com");
        assert_eq!(body["solution"]["cookies"][0]["httpOnly"], true);
        assert_eq!(body["solution"]["cookies"][0]["expires"], 1_900_000_000);
        assert_eq!(body["solution"]["cookies"][1]["domain"], "www.example.com");
        assert_eq!(body["solution"]["cookies"][1]["expires"], -1);

        server.stop().await;
    }

    #[tokio::test]
    async fn sandbox_pool_clearance_rejects_expired_and_falls_back_when_upstream_fails() {
        let root = std::env::temp_dir().join(format!("pm-clearance-{}", crate::db::new_id()));
        std::fs::create_dir_all(&root).unwrap();
        let sandbox = crate::sandbox_pool::SandboxPool::new(
            root.join("pm-sandbox"),
            root.join("extensions"),
            root.clone(),
        );
        let mgr = crate::engines::EngineManager::new(root.clone(), reqwest::Client::new());
        mgr.attach_browser_sessions(sandbox.clone());

        // Mock upstream FlareSolverr that fails with "Challenge not detected!"
        let failing_upstream = axum::Router::new().route(
            "/v1",
            axum::routing::post(|| async {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "status": "error", "message": "Challenge not detected!" })),
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_port = listener.local_addr().unwrap().port();
        let up_handle = tokio::spawn(async move {
            axum::serve(listener, failing_upstream).await.unwrap();
        });
        mgr.clearance.set_upstream_solver(Arc::new(move || {
            Box::pin(async move { Some((format!("http://127.0.0.1:{up_port}"), 30)) })
        }));

        let base = mgr.clearance.start().await.unwrap();
        let client = crate::ssrf::direct_http_builder().build().unwrap();

        // Save an EXPIRED cf_clearance -> must not be served.
        sandbox
            .save_browser_session(
                "suwayomi-701",
                crate::sandbox_pool::BrowserSessionRecord {
                    user_agent: Some("WebView2/Old".to_string()),
                    updated_at: Some("2026-01-01T00:00:00Z".to_string()),
                    cookies: vec![StoredCookie {
                        name: "cf_clearance".to_string(),
                        value: "stale".to_string(),
                        domain: "comix.to".to_string(),
                        path: "/".to_string(),
                        expires: Some(1_000_000.0),
                        host_only: false,
                        http_only: true,
                        secure: true,
                    }],
                },
            )
            .await;

        let expired_resp = client
            .post(format!("{base}/v1"))
            .json(&json!({ "cmd": "request.get", "url": "https://comix.to/home" }))
            .send()
            .await
            .unwrap();
        assert_eq!(expired_resp.status(), StatusCode::INTERNAL_SERVER_ERROR);

        // Save a FRESH cf_clearance -> upstream fails, bridge falls back to WebView2 session!
        let future_epoch = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs_f64()
            + 3600.0;
        sandbox
            .save_browser_session(
                "suwayomi-701",
                crate::sandbox_pool::BrowserSessionRecord {
                    user_agent: Some("WebView2/Fresh-135".to_string()),
                    updated_at: Some("2026-12-26T00:00:00Z".to_string()),
                    cookies: vec![StoredCookie {
                        name: "cf_clearance".to_string(),
                        value: "fresh_token".to_string(),
                        domain: "comix.to".to_string(),
                        path: "/".to_string(),
                        expires: Some(future_epoch),
                        host_only: false,
                        http_only: true,
                        secure: true,
                    }],
                },
            )
            .await;

        let ok_resp = client
            .post(format!("{base}/v1"))
            .json(&json!({ "cmd": "request.get", "url": "https://api.comix.to/v2" }))
            .send()
            .await
            .unwrap();
        assert_eq!(ok_resp.status(), StatusCode::OK);
        let body: Value = ok_resp.json().await.unwrap();
        assert_eq!(body["solution"]["userAgent"], "WebView2/Fresh-135");
        assert_eq!(body["solution"]["cookies"][0]["value"], "fresh_token");
        assert_eq!(body["solution"]["cookies"][0]["domain"], ".comix.to");

        mgr.clearance.stop().await;
        up_handle.abort();
        let _ = std::fs::remove_dir_all(&root);
    }
}
