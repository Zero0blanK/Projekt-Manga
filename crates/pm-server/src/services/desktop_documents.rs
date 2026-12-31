use axum::{
    extract::Request,
    http::{header, HeaderValue},
    middleware::Next,
    response::Response,
};

// The renderer uses inline style attributes for layout, workers for OCR/HLS,
// and the platform's Tauri endpoints for IPC. Executable scripts come from the
// desktop frontend distribution.
const SPA_CSP: &str = concat!(
    "default-src 'self'; ",
    "script-src 'self' 'wasm-unsafe-eval'; ",
    "style-src 'self' 'unsafe-inline'; ",
    "font-src 'self' data:; img-src 'self' data: blob: https: http:; ",
    "connect-src 'self' blob: data: ipc: http://ipc.localhost https://ipc.localhost; ",
    "media-src 'self' blob: data:; worker-src 'self' blob:; ",
    "frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
);

pub(crate) async fn protect_desktop_documents(request: Request, next: Next) -> Response {
    let is_api = request.uri().path() == "/api" || request.uri().path().starts_with("/api/");
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if !is_api
        && headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.split(';').next() == Some("text/html"))
    {
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(SPA_CSP),
        );
    }
    response
}
