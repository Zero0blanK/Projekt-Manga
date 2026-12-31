//! Manual Settings probes only. A completed result is never reused for the next test.

use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, OnceCell};

const BUDGET: Duration = Duration::from_secs(8);
const MAX_HEALTH_BYTES: usize = 64 * 1024;
const MAX_PENDING: usize = 8;

type Check = OnceCell<Result<Value, String>>;
type CheckKey = (String, String);

#[derive(Clone, Default)]
pub(super) struct ConnectionChecks {
    pending: Arc<Mutex<HashMap<CheckKey, Weak<Check>>>>,
}

impl ConnectionChecks {
    pub(super) async fn run(
        &self,
        client: &Client,
        provider: String,
        base: String,
    ) -> Result<Value, String> {
        let key = (provider, base);
        let check = {
            let mut pending = self.pending.lock().await;
            pending.retain(|_, check| check.strong_count() > 0);
            if let Some(check) = pending.get(&key).and_then(Weak::upgrade) {
                check
            } else {
                if pending.len() >= MAX_PENDING {
                    return Err("Connection checks are busy. Try again shortly.".into());
                }
                let check = Arc::new(OnceCell::new());
                pending.insert(key.clone(), Arc::downgrade(&check));
                check
            }
        };
        // The map stores weak handles. If the caller disconnects, the last
        // waiter drops the HTTP future and a later test can start immediately.
        check
            .get_or_init(|| async {
                tokio::time::timeout(BUDGET, inspect_health(client, &key.0, &key.1))
                    .await
                    .map_err(|_| "Connection check timed out after 8 seconds.".to_string())?
            })
            .await
            .clone()
    }
}

async fn inspect_health(client: &Client, expected: &str, base: &str) -> Result<Value, String> {
    let start = Instant::now();
    let get = |path: &str| {
        client
            .get(format!("{base}{path}"))
            .header(reqwest::header::ACCEPT, "application/json, text/plain")
            .header(reqwest::header::CACHE_CONTROL, "no-cache")
            .send()
    };
    let connection_error = |error: reqwest::Error| {
        if error.is_timeout() {
            "Connection check timed out after 8 seconds."
        } else {
            "Could not reach the service. Check its address and whether it is running."
        }
        .to_string()
    };
    let mut response = get("/health").await.map_err(connection_error)?;
    if matches!(response.status().as_u16(), 404 | 405 | 501) {
        drop(response);
        response = get("/").await.map_err(connection_error)?;
    }
    if !response.status().is_success() {
        return Err(status_error(response.status()));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(connection_error)? {
        if chunk.len() > MAX_HEALTH_BYTES - bytes.len() {
            return Err(
                "Health response exceeded 64 KiB. Check the configured service URL.".into(),
            );
        }
        bytes.extend_from_slice(&chunk);
    }
    let elapsed = start.elapsed().as_millis() as u64;
    summarize_health(base, expected, &String::from_utf8_lossy(&bytes), elapsed)
}

fn status_error(status: StatusCode) -> String {
    let code = status.as_u16();
    match code {
        300..=399 => "The service redirected the check. Use its final base URL.".into(),
        401 | 403 => format!("Service denied access (HTTP {code}). Check its access settings."),
        429 => "The service is rate limited (HTTP 429). Wait before testing again.".into(),
        404 | 405 | 501 => format!("No health endpoint found (HTTP {code}). Check the base URL."),
        _ => format!("Service unavailable (HTTP {code}). Check the service logs."),
    }
}

fn summarize_health(base: &str, expected: &str, text: &str, elapsed: u64) -> Result<Value, String> {
    let response = serde_json::from_str::<Value>(text).unwrap_or(Value::Null);
    let status = &response["status"];
    let health = status.as_str().unwrap_or(text).trim().to_ascii_lowercase();
    if response["healthy"] == false
        || response["ready"] == false
        || response["ok"] == false
        || status == false
        || matches!(
            health.as_str(),
            "unhealthy"
                | "starting"
                | "stopping"
                | "initializing"
                | "unavailable"
                | "error"
                | "failed"
                | "failure"
                | "offline"
                | "down"
                | "not ready"
                | "not_ready"
                | "not-ready"
                | "notready"
        )
    {
        return Err(
            "The service reports that it is unhealthy. Check its logs and retry when ready.".into(),
        );
    }
    if text.trim_start().starts_with('<') {
        return Err("The service returned a web page. Check the base URL.".into());
    }
    let lower = text.to_ascii_lowercase();
    let detected = if lower.contains("byparr") {
        "byparr"
    } else if lower.contains("flaresolverr") {
        "flaresolverr"
    } else {
        "unknown"
    };
    let warning = if detected == "unknown" {
        Some(
            "The endpoint responded, but the service could not be identified. Check the base URL."
                .to_string(),
        )
    } else if expected != "off" && expected != detected {
        Some(format!(
            "Detected {detected} at this URL. Check the selected provider."
        ))
    } else {
        None
    };
    let message = ["msg", "message", "status"]
        .iter()
        .find_map(|key| response[*key].as_str())
        .filter(|value| !value.is_empty())
        .unwrap_or("Service is reachable");
    Ok(json!({
        "ok": true,
        "url": base,
        "detectedProvider": detected,
        "version": response["version"].as_str().map(|value| value.chars().take(80).collect::<String>()),
        "message": message.chars().take(200).collect::<String>(),
        "latencyMs": elapsed,
        "warning": warning,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Router};
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn reachable_service_is_not_always_ready() {
        for body in [
            r#"{"ready":false,"status":"ok"}"#,
            "starting",
            "initializing",
            "stopping",
        ] {
            assert!(summarize_health("http://localhost", "off", body, 0).is_err());
        }
    }

    #[tokio::test]
    async fn concurrent_checks_share_one_request_and_retest_observes_outage() {
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        let app = Router::new()
            .route(
                "/health",
                get(move || {
                    let count = counter.fetch_add(1, Ordering::Relaxed);
                    async move {
                        if count == 0 {
                            (StatusCode::OK, "Byparr")
                        } else {
                            (StatusCode::SERVICE_UNAVAILABLE, "offline")
                        }
                    }
                }),
            )
            .route("/", get(|| async { "Byparr" }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let checks = ConnectionChecks::default();
        let client = Client::builder().no_proxy().build().unwrap();
        let probe = || checks.run(&client, "byparr".into(), base.clone());
        let results = futures_util::future::join_all((0..10).map(|_| probe())).await;
        assert!(results.iter().all(Result::is_ok));
        assert_eq!(hits.load(Ordering::Relaxed), 1);
        assert!(probe().await.unwrap_err().contains("503"));
        server.abort();
    }
}
