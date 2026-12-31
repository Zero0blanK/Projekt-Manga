//! Shared HTTP response envelopes, path/ID validation, auth extraction, and process metrics.

use crate::auth;
use crate::sandbox_pool::SourceCallError;
use crate::state::AppState;
use axum::{
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

pub(crate) fn is_safe_path_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub(crate) fn ok_json(data: Value) -> Json<Value> {
    Json(json!({ "success": true, "message": "OK", "data": data }))
}

pub(crate) fn err_json(
    status: StatusCode,
    message: &str,
    code: Option<&str>,
    url: Option<&str>,
) -> Response {
    let mut body = json!({ "success": false, "message": message });
    if let Some(obj) = body.as_object_mut() {
        if let Some(c) = code {
            obj.insert("code".to_string(), json!(c));
        }
        if let Some(u) = url {
            obj.insert("url".to_string(), json!(u));
        }
    }
    (status, Json(body)).into_response()
}

pub(crate) fn source_err_response(err: SourceCallError) -> Response {
    let status = match err.code.as_deref() {
        Some("NOT_FOUND") => StatusCode::NOT_FOUND,
        Some("CHALLENGE_REQUIRED") | Some("BLOCKED") => StatusCode::FORBIDDEN,
        Some("RATE_LIMITED") => StatusCode::TOO_MANY_REQUESTS,
        Some("TIMEOUT") => StatusCode::GATEWAY_TIMEOUT,
        _ => StatusCode::BAD_GATEWAY,
    };
    err_json(status, &err.message, err.code.as_deref(), err.url.as_deref())
}

pub(crate) fn current_user_id(state: &AppState, headers: &HeaderMap) -> Option<String> {
    auth::resolve_user_from_headers(&state.config.db_path, headers)
        .and_then(|u| u.get("id").and_then(|v| v.as_str()).map(ToString::to_string))
}

#[derive(Deserialize)]
pub(crate) struct HistoryQuery {
    pub(crate) limit: Option<i64>,
    pub(crate) offset: Option<i64>,
    pub(crate) page: Option<i64>,
}
/// Returns the current process resident set size (RSS) in MiB.
pub fn process_rss_mb() -> u64 {
    #[cfg(windows)]
    {
        #[repr(C)]
        #[allow(non_snake_case)]
        struct ProcessMemoryCounters {
            cb: u32,
            PageFaultCount: u32,
            PeakWorkingSetSize: usize,
            WorkingSetSize: usize,
            QuotaPeakPagedPoolUsage: usize,
            QuotaPagedPoolUsage: usize,
            QuotaPeakNonPagedPoolUsage: usize,
            QuotaNonPagedPoolUsage: usize,
            PagefileUsage: usize,
            PeakPagefileUsage: usize,
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GetCurrentProcess() -> *mut std::ffi::c_void;
            fn K32GetProcessMemoryInfo(
                process: *mut std::ffi::c_void,
                ppsmem_counters: *mut ProcessMemoryCounters,
                cb: u32,
            ) -> i32;
        }
        let mut pmc = std::mem::MaybeUninit::<ProcessMemoryCounters>::zeroed();
        let size = std::mem::size_of::<ProcessMemoryCounters>() as u32;
        let ok = unsafe {
            (*pmc.as_mut_ptr()).cb = size;
            K32GetProcessMemoryInfo(GetCurrentProcess(), pmc.as_mut_ptr(), size)
        };
        if ok != 0 {
            let ws = unsafe { pmc.assume_init().WorkingSetSize };
            return (ws as u64) / (1024 * 1024);
        }
        0
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(statm) = std::fs::read_to_string("/proc/self/statm") {
            if let Some(rss_pages) = statm.split_whitespace().nth(1).and_then(|s| s.parse::<u64>().ok()) {
                return (rss_pages * 4096) / (1024 * 1024);
            }
        }
        0
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        0
    }
}

