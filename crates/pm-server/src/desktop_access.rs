use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    extract::{Request, State},
    http::{header, HeaderMap, Method, StatusCode},
    middleware::Next,
    response::Response,
};
use base64::Engine;
use rand::RngCore;
use tokio::sync::Mutex;

use crate::{crypto::constant_time_eq, err_json};

pub const DESKTOP_COOKIE: &str = "pm_desktop_access";
pub const DESKTOP_HEADER: &str = "x-projektmanga-desktop-token";
const AUTH_ATTEMPTS: usize = 20;
const AUTH_WINDOW: Duration = Duration::from_secs(60);

pub(crate) fn launch_token() -> String {
    let mut bytes = [0; 32];
    rand::rng().fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

#[derive(Clone)]
pub(crate) struct DesktopAccess {
    authority: String,
    origin: String,
    native_token: Arc<str>,
    web_token: Arc<str>,
    app_locked: Arc<AtomicBool>,
    attempts: Arc<Mutex<(Instant, usize)>>,
}

impl DesktopAccess {
    pub(crate) fn new(
        port: u16,
        native_token: &str,
        web_token: &str,
        app_locked: Arc<AtomicBool>,
    ) -> Self {
        let authority = format!("127.0.0.1:{port}");
        Self {
            origin: format!("http://{authority}"),
            authority,
            native_token: Arc::from(native_token),
            web_token: Arc::from(web_token),
            app_locked,
            attempts: Arc::new(Mutex::new((Instant::now(), 0))),
        }
    }

    fn has_cookie(&self, headers: &HeaderMap) -> bool {
        headers
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(';'))
            .filter_map(|pair| pair.trim().split_once('='))
            .any(|(key, value)| {
                key == DESKTOP_COOKIE
                    && constant_time_eq(value.as_bytes(), self.web_token.as_bytes())
            })
    }

    async fn count_auth_attempt(&self) -> bool {
        let mut attempts = self.attempts.lock().await;
        if attempts.0.elapsed() >= AUTH_WINDOW {
            *attempts = (Instant::now(), 0);
        }
        if attempts.1 >= AUTH_ATTEMPTS {
            return false;
        }
        attempts.1 += 1;
        true
    }
}

pub(crate) async fn require_desktop_access(
    State(access): State<DesktopAccess>,
    request: Request,
    next: Next,
) -> Response {
    let headers = request.headers();
    if !headers
        .get(header::HOST)
        .is_some_and(|host| host.as_bytes() == access.authority.as_bytes())
    {
        return err_json(
            StatusCode::FORBIDDEN,
            "Invalid desktop authority",
            None,
            None,
        );
    }

    let method = request.method();
    let path = request.uri().path();
    let read = method == Method::GET || method == Method::HEAD;
    let oauth_callback = path.strip_prefix("/api/trackers/").is_some_and(|suffix| {
        suffix
            .split_once('/')
            .is_some_and(|(tracker, action)| !tracker.is_empty() && action == "callback")
    });
    if method == Method::GET && oauth_callback {
        if access.app_locked.load(Ordering::Acquire) {
            return err_json(
                StatusCode::LOCKED,
                "Projekt Manga is locked. Unlock the app to continue.",
                Some("APP_LOCKED"),
                None,
            );
        }
        // The callback verifies and consumes a provider-bound, expiring OAuth state.
        return next.run(request).await;
    }

    let wrong_origin = headers
        .get(header::ORIGIN)
        .is_some_and(|origin| origin.as_bytes() != access.origin.as_bytes());
    let foreign_browser = headers
        .get("sec-fetch-site")
        .is_some_and(|site| !matches!(site.as_bytes(), b"same-origin" | b"none"));
    let api = path == "/api" || path.starts_with("/api/");
    let cache_asset = path == "/cache-assets" || path.starts_with("/cache-assets/");
    if (!api && !cache_asset && read)
        || (read && matches!(path, "/api/health" | "/api/health/ready"))
    {
        return next.run(request).await;
    }
    if wrong_origin || foreign_browser {
        return err_json(
            StatusCode::FORBIDDEN,
            "Desktop requests must be same-origin",
            None,
            None,
        );
    }
    if method == Method::POST && path == "/api/desktop/activate" {
        // Single-instance activation verifies the native token in its own request body.
        return next.run(request).await;
    }
    let native = headers
        .get(DESKTOP_HEADER)
        .is_some_and(|token| constant_time_eq(token.as_bytes(), access.native_token.as_bytes()));
    if !native && !access.has_cookie(headers) {
        return err_json(
            StatusCode::UNAUTHORIZED,
            "Open this action in Projekt Manga Desktop",
            None,
            None,
        );
    }
    if access.app_locked.load(Ordering::Acquire) && (api || cache_asset) {
        return err_json(
            StatusCode::LOCKED,
            "Projekt Manga is locked. Unlock the app to continue.",
            Some("APP_LOCKED"),
            None,
        );
    }
    if method == Method::POST
        && matches!(path, "/api/auth/login" | "/api/auth/register")
        && !access.count_auth_attempt().await
    {
        return err_json(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many sign-in attempts",
            None,
            None,
        );
    }
    next.run(request).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        middleware,
        routing::{get, post},
        Router,
    };

    #[tokio::test]
    async fn enforces_host_origin_token_app_lock_and_login_rate_limit() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let locked = Arc::new(AtomicBool::new(false));
        let access = DesktopAccess::new(port, "native-secret", "web-secret", Arc::clone(&locked));
        let app = Router::new()
            .route("/api/health", get(|| async { StatusCode::OK }))
            .route("/api/manga", get(|| async { StatusCode::OK }))
            .route("/api/auth/login", post(|| async { StatusCode::OK }))
            .route("/api/trackers/anilist/callback", get(|| async { StatusCode::OK }))
            .route("/cache-assets/cover.png", get(|| async { StatusCode::OK }))
            .layer(middleware::from_fn_with_state(access, require_desktop_access));

        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base = format!("http://127.0.0.1:{port}");
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // 1. Wrong Host header -> 403
        let res = client
            .get(format!("{base}/api/manga"))
            .header(header::HOST, format!("evil.example:{port}"))
            .header(DESKTOP_HEADER, "native-secret")
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);

        // 2. Foreign Origin -> 403
        let res = client
            .get(format!("{base}/api/manga"))
            .header(header::ORIGIN, "https://attacker.invalid")
            .header(DESKTOP_HEADER, "native-secret")
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);

        // 3. Missing credentials -> 401
        let res = client.get(format!("{base}/api/manga")).send().await.unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

        // 4. Valid cookie -> 200
        let res = client
            .get(format!("{base}/api/manga"))
            .header(header::COOKIE, format!("{DESKTOP_COOKIE}=web-secret"))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        // 5. App Lock enabled -> 423 Locked on API and cache-assets, 200 on /api/health
        locked.store(true, Ordering::Release);
        for uri in ["/api/manga", "/cache-assets/cover.png"] {
            let res = client
                .get(format!("{base}{uri}"))
                .header(DESKTOP_HEADER, "native-secret")
                .send()
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::LOCKED, "expected 423 for {uri}");
        }
        let health = client.get(format!("{base}/api/health")).send().await.unwrap();
        assert_eq!(health.status(), StatusCode::OK);

        // 6. OAuth callback blocked while locked, allowed without cookie once unlocked
        let cb_locked = client
            .get(format!("{base}/api/trackers/anilist/callback"))
            .send()
            .await
            .unwrap();
        assert_eq!(cb_locked.status(), StatusCode::LOCKED);

        locked.store(false, Ordering::Release);
        let cb = client
            .get(format!("{base}/api/trackers/anilist/callback"))
            .send()
            .await
            .unwrap();
        assert_eq!(cb.status(), StatusCode::OK);

        // 7. Login attempts rate-limited after 20 requests
        for i in 0..=AUTH_ATTEMPTS {
            let res = client
                .post(format!("{base}/api/auth/login"))
                .header(DESKTOP_HEADER, "native-secret")
                .send()
                .await
                .unwrap();
            if i < AUTH_ATTEMPTS {
                assert_eq!(res.status(), StatusCode::OK);
            } else {
                assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
            }
        }

        server_task.abort();
    }
}
