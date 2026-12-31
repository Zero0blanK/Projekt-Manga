//! Media streaming proxy (HLS/MP4/WebVTT), image proxy, AniList metadata, and thumbnail/cover caching.

#[allow(unused_imports)]
use super::prelude::*;
use crate::media_proxy::{is_hls_playlist, safe_media_content_type, to_webvtt, MediaTicket, MediaTicketKind};
use crate::raster_image::{RasterError, RasterImage, MAX_IMAGE_BYTES};
use sha2::{Digest, Sha256};
#[derive(Deserialize)]
struct MediaProxyQuery {
    t: String,
    audio: Option<String>,
}

const DEFAULT_MEDIA_UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async fn media_proxy(
    State(state): State<AppState>,
    method: Method,
    Query(q): Query<MediaProxyQuery>,
    req_headers: HeaderMap,
) -> Response {
    let ticket = {
        let guard = state.media_tickets.lock().await;
        guard.get(&q.t).cloned()
    };
    let Some(ticket) = ticket else {
        return err_json(
            StatusCode::FORBIDDEN,
            "This video link has expired. Reopen the episode.",
            None,
            None,
        );
    };
    let parsed = match ssrf::validate_public_http_url(&ticket.url).await {
        Ok(u) => u,
        Err(msg) => return err_json(StatusCode::BAD_REQUEST, &msg, None, None),
    };
    let is_head = method == Method::HEAD;
    let audio_compat = q.audio.as_deref() == Some("compat");
    let compat_suffix = if audio_compat { "&audio=compat" } else { "" };

    // Demuxed HLS stream (video playlist + external audio renditions): synthesize a master playlist.
    if ticket.kind == MediaTicketKind::Stream && !ticket.audio_tracks.is_empty() {
        for track in &ticket.audio_tracks {
            if let Err(msg) = ssrf::validate_public_http_url(&track.url).await {
                return err_json(StatusCode::BAD_REQUEST, &msg, None, None);
            }
        }
        let mut out_headers = HeaderMap::new();
        out_headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/vnd.apple.mpegurl"),
        );
        out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        out_headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
        if is_head {
            return (StatusCode::OK, out_headers).into_response();
        }
        let mut tickets = state.media_tickets.lock().await;
        let mut lines = vec!["#EXTM3U".to_string(), "#EXT-X-VERSION:3".to_string()];
        for (i, track) in ticket.audio_tracks.iter().enumerate() {
            let label = track
                .lang
                .replace(['\r', '\n', '"'], " ")
                .trim()
                .to_string();
            let label = if label.is_empty() {
                format!("Audio {}", i + 1)
            } else {
                label
            };
            let audio_tok = db::new_id();
            insert_media_ticket(
                &mut tickets,
                audio_tok.clone(),
                MediaTicket {
                    url: track.url.clone(),
                    kind: MediaTicketKind::Stream,
                    headers: track.headers.clone(),
                    audio_tracks: vec![],
                    created_at: Instant::now(),
                },
            );
            let is_default = if i == 0 { "YES" } else { "NO" };
            lines.push(format!(
                "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"{label}\",LANGUAGE=\"{label}\",DEFAULT={is_default},AUTOSELECT=YES,URI=\"/api/source/media-proxy?t={audio_tok}{compat_suffix}\""
            ));
        }
        let video_tok = db::new_id();
        insert_media_ticket(
            &mut tickets,
            video_tok.clone(),
            MediaTicket {
                url: ticket.url.clone(),
                kind: MediaTicketKind::Stream,
                headers: ticket.headers.clone(),
                audio_tracks: vec![],
                created_at: Instant::now(),
            },
        );
        drop(tickets);
        lines.push("#EXT-X-STREAM-INF:BANDWIDTH=2000000,AUDIO=\"audio\"".to_string());
        lines.push(format!("/api/source/media-proxy?t={video_tok}{compat_suffix}"));
        let body = format!("{}\n", lines.join("\n"));
        return (StatusCode::OK, out_headers, body).into_response();
    }

    let build_upstream = |use_head: bool| {
        let mut req = if use_head {
            state.guarded_http.head(parsed.clone())
        } else {
            state.guarded_http.get(parsed.clone())
        };
        let mut has_ua = false;
        for (k, v) in &ticket.headers {
            let lk = k.to_ascii_lowercase();
            if !matches!(lk.as_str(), "referer" | "origin" | "user-agent") {
                continue;
            }
            if lk == "user-agent" {
                has_ua = true;
            }
            if let (Ok(name), Ok(val)) =
                (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v))
            {
                req = req.header(name, val);
            }
        }
        if !has_ua {
            req = req.header(header::USER_AGENT, DEFAULT_MEDIA_UA);
        }
        req = req.header(header::ACCEPT, "*/*");
        if ticket.kind == MediaTicketKind::Stream {
            if let Some(range) = req_headers.get(header::RANGE) {
                req = req.header(header::RANGE, range);
            }
        }
        req
    };

    let resp = match if is_head {
        match ssrf::send_public_get(&state.guarded_http, build_upstream(true)).await {
            Ok(r) if r.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED
                || r.status() == reqwest::StatusCode::NOT_IMPLEMENTED =>
            {
                ssrf::send_public_get(&state.guarded_http, build_upstream(false)).await
            }
            other => other,
        }
    } else {
        ssrf::send_public_get(&state.guarded_http, build_upstream(false)).await
    } {
        Ok(r) => r,
        Err(e) => {
            return err_json(
                StatusCode::BAD_GATEWAY,
                &format!("The video host could not be reached: {e}"),
                None,
                None,
            );
        }
    };

    let status_u16 = resp.status().as_u16();
    if status_u16 == 416 {
        let mut out_headers = HeaderMap::new();
        if let Some(cr) = resp.headers().get(header::CONTENT_RANGE) {
            out_headers.insert(header::CONTENT_RANGE, cr.clone());
        }
        out_headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
        return (StatusCode::RANGE_NOT_SATISFIABLE, out_headers).into_response();
    }
    if !(200..300).contains(&status_u16) {
        if status_u16 == 404 || status_u16 == 410 {
            return err_json(
                StatusCode::NOT_FOUND,
                "The video host no longer has this file",
                None,
                None,
            );
        }
        return err_json(
            StatusCode::BAD_GATEWAY,
            &format!("The video host answered {status_u16}"),
            None,
            None,
        );
    }

    let status = StatusCode::from_u16(status_u16).unwrap_or(StatusCode::OK);
    let final_url = resp.url().clone();
    let raw_ct = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);

    if is_head {
        let mut out_headers = HeaderMap::new();
        out_headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
        if ticket.kind == MediaTicketKind::Subtitle {
            out_headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/vtt; charset=utf-8"),
            );
            out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            return (StatusCode::OK, out_headers).into_response();
        }
        let safe_ct = safe_media_content_type(raw_ct.as_deref());
        let is_pl = safe_ct == "application/vnd.apple.mpegurl";
        out_headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(safe_ct));
        for h in [
            header::CONTENT_LENGTH,
            header::CONTENT_RANGE,
            header::ACCEPT_RANGES,
        ] {
            if is_pl && h == header::CONTENT_LENGTH {
                continue;
            }
            if let Some(v) = resp.headers().get(&h) {
                out_headers.insert(h, v.clone());
            }
        }
        if !is_pl && !out_headers.contains_key(header::ACCEPT_RANGES) {
            out_headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        }
        out_headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(if is_pl { "no-store" } else { "private, max-age=3600" }),
        );
        return (status, out_headers).into_response();
    }

    // Subtitles: convert SRT/ASS/SSA to WebVTT so HTML5 <track> renders them natively.
    if ticket.kind == MediaTicketKind::Subtitle {
        const MAX_SUBTITLE_BYTES: usize = 4 * 1024 * 1024;
        if resp.content_length().is_some_and(|n| n > MAX_SUBTITLE_BYTES as u64) {
            return err_json(StatusCode::BAD_GATEWAY, "Subtitle too large", None, None);
        }
        let mut resp = resp;
        let mut bytes = Vec::new();
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    if chunk.len() > MAX_SUBTITLE_BYTES - bytes.len() {
                        return err_json(StatusCode::BAD_GATEWAY, "Subtitle too large", None, None);
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(e) => {
                    return err_json(
                        StatusCode::BAD_GATEWAY,
                        &format!("Subtitle read failed: {e}"),
                        None,
                        None,
                    );
                }
            }
        }
        let text = String::from_utf8_lossy(&bytes);
        let vtt = to_webvtt(&text);
        let mut out_headers = HeaderMap::new();
        out_headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/vtt; charset=utf-8"),
        );
        out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
        out_headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
        return (status, out_headers, vtt).into_response();
    }

    // Peek the first bytes of the stream so disguised HLS playlists (e.g. `.txt`/`.png` or
    // extensionless URLs serving `#EXTM3U` with `text/plain` or `application/octet-stream`)
    // are always rewritten to signed proxy tickets and served as `application/vnd.apple.mpegurl`.
    let mut passthrough_headers = HeaderMap::new();
    for h in [
        header::CONTENT_LENGTH,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
    ] {
        if let Some(v) = resp.headers().get(&h) {
            passthrough_headers.insert(h, v.clone());
        }
    }

    let mut byte_stream = resp.bytes_stream();
    let mut prefix: Vec<u8> = Vec::with_capacity(64);
    while prefix.len() < 32 {
        match byte_stream.next().await {
            Some(Ok(chunk)) => prefix.extend_from_slice(&chunk),
            Some(Err(e)) => {
                return err_json(
                    StatusCode::BAD_GATEWAY,
                    &format!("Media stream read failed: {e}"),
                    None,
                    None,
                );
            }
            None => break,
        }
    }

    if is_hls_playlist(&prefix) {
        const MAX_PLAYLIST_BYTES: usize = 4 * 1024 * 1024;
        while let Some(next) = byte_stream.next().await {
            match next {
                Ok(chunk) => {
                    if prefix.len() + chunk.len() > MAX_PLAYLIST_BYTES {
                        return err_json(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            "The video host sent an oversized playlist",
                            None,
                            None,
                        );
                    }
                    prefix.extend_from_slice(&chunk);
                }
                Err(e) => {
                    return err_json(
                        StatusCode::BAD_GATEWAY,
                        &format!("Playlist read failed: {e}"),
                        None,
                        None,
                    );
                }
            }
        }
        let text = String::from_utf8_lossy(&prefix);
        let mut tickets = state.media_tickets.lock().await;
        let parent_headers = ticket.headers.clone();
        let rewritten = media_proxy::rewrite_hls_playlist_compat(
            &text,
            &final_url,
            audio_compat,
            |abs_url| {
                let tok = db::new_id();
                insert_media_ticket(
                    &mut tickets,
                    tok.clone(),
                    MediaTicket {
                        url: abs_url,
                        kind: MediaTicketKind::Stream,
                        headers: parent_headers.clone(),
                        audio_tracks: vec![],
                        created_at: Instant::now(),
                    },
                );
                tok
            },
        );
        drop(tickets);
        let mut out_headers = HeaderMap::new();
        out_headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/vnd.apple.mpegurl"),
        );
        out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        out_headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
        return (status, out_headers, rewritten).into_response();
    }

    let safe_ct = safe_media_content_type(raw_ct.as_deref());
    if audio_compat && (safe_ct == "video/mp2t" || safe_ct == "video/mp4" || safe_ct == "application/octet-stream") {
        const MAX_COMPAT_SEG_BYTES: usize = 32 * 1024 * 1024;
        let mut buf = prefix;
        let mut within_limit = buf.len() <= MAX_COMPAT_SEG_BYTES;
        if within_limit {
            while let Some(next) = byte_stream.next().await {
                match next {
                    Ok(chunk) => {
                        if buf.len() + chunk.len() > MAX_COMPAT_SEG_BYTES {
                            within_limit = false;
                            break;
                        }
                        buf.extend_from_slice(&chunk);
                    }
                    Err(e) => {
                        return err_json(
                            StatusCode::BAD_GATEWAY,
                            &format!("Media segment read failed: {e}"),
                            None,
                            None,
                        );
                    }
                }
            }
        }
        if within_limit {
            let is_mp4 = safe_ct == "video/mp4"
                || buf.len() >= 8 && &buf[4..8] == b"ftyp";
            let final_bytes = media_proxy::transcode_compat_audio(&buf, is_mp4)
                .await
                .unwrap_or(buf);
            let mut out_headers = HeaderMap::new();
            out_headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static(if is_mp4 { "video/mp4" } else { "video/mp2t" }),
            );
            out_headers.insert(header::CONTENT_LENGTH, HeaderValue::from(final_bytes.len()));
            out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
            out_headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
            return (status, out_headers, final_bytes).into_response();
        }
        // Oversized segment falls through without transcode
        let mut out_headers = passthrough_headers;
        out_headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(safe_ct));
        out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
        out_headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
        let prefix_chunk = axum::body::Bytes::from(buf);
        let combined = stream::once(async move { Ok::<_, reqwest::Error>(prefix_chunk) }).chain(byte_stream);
        return (status, out_headers, Body::from_stream(combined)).into_response();
    }
    let mut out_headers = passthrough_headers;
    out_headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(safe_ct));
    if !out_headers.contains_key(header::ACCEPT_RANGES) {
        out_headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    }
    out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
    out_headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    let prefix_chunk = axum::body::Bytes::from(prefix);
    let combined = stream::once(async move { Ok::<_, reqwest::Error>(prefix_chunk) }).chain(byte_stream);
    (status, out_headers, Body::from_stream(combined)).into_response()
}


#[derive(Deserialize)]
struct ImageProxyQuery {
    url: String,
    source_id: Option<String>,
    referer: Option<String>,
}

const BROWSER_IMAGE_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

pub(super) async fn build_image_request(
    state: &AppState,
    parsed: url::Url,
    source_id: Option<&str>,
    explicit_referer: Option<String>,
) -> reqwest::RequestBuilder {
    let mut referer = explicit_referer;
    let mut ua = BROWSER_IMAGE_UA.to_string();
    let mut cookie_hdr: Option<String> = None;

    if let Some(sid) = source_id {
        if referer.is_none() {
            if let Ok(spec) = state.resolve_source(sid).await {
                if !spec.base_url.is_empty() {
                    referer = Some(spec.base_url);
                }
            }
        }
        if let Some(sess) = state.sandbox.get_browser_session(sid).await {
            if let Some(sua) = sess.user_agent {
                if !sua.is_empty() {
                    ua = sua;
                }
            }
            if let Some(host) = parsed.host_str() {
                let h = host.to_ascii_lowercase();
                let matching: Vec<String> = sess
                    .cookies
                    .iter()
                    .filter(|c| {
                        let d = c.domain.trim_start_matches('.').to_ascii_lowercase();
                        h == d || h.ends_with(&format!(".{d}"))
                    })
                    .map(|c| format!("{}={}", c.name, c.value))
                    .collect();
                if !matching.is_empty() {
                    cookie_hdr = Some(matching.join("; "));
                }
            }
        }
    }
    if referer.is_none() {
        if let Some(host) = parsed.host_str() {
            referer = Some(format!("{}://{host}/", parsed.scheme()));
        }
    }

    let mut req = state
        .guarded_http
        .get(parsed)
        .header(header::USER_AGENT, ua)
        .header(
            header::ACCEPT,
            "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        );
    if let Some(ref r) = referer {
        if let Ok(val) = HeaderValue::from_str(r) {
            req = req.header(header::REFERER, val);
        }
    }
    if let Some(ref ck) = cookie_hdr {
        if let Ok(val) = HeaderValue::from_str(ck) {
            req = req.header(header::COOKIE, val);
        }
    }
    req
}

async fn image_proxy(State(state): State<AppState>, Query(q): Query<ImageProxyQuery>) -> Response {
    let cache_control = if q.source_id.is_some() {
        "private, max-age=3600"
    } else {
        "public, max-age=86400"
    };
    stream_source_image(&state, &q.url, q.source_id.as_deref(), q.referer, cache_control).await
}

async fn stream_source_image(
    state: &AppState,
    raw_url: &str,
    source: Option<&str>,
    referer: Option<String>,
    cache_control: &'static str,
) -> Response {
    if let Some(request) = url::Url::parse(raw_url)
        .ok()
        .as_ref()
        .and_then(|url| state.engines.suwayomi_image_request(url))
    {
        return match request.send().await {
            Ok(response) => streamed_raster_response(response, MAX_IMAGE_BYTES, cache_control).await,
            Err(_) => err_json(
                StatusCode::BAD_GATEWAY,
                "Configured image service is unavailable",
                None,
                None,
            ),
        };
    }
    let url = match ssrf::validate_public_http_url(raw_url).await {
        Ok(u) => u,
        Err(message) => return err_json(StatusCode::BAD_REQUEST, &message, None, None),
    };
    let request = build_image_request(state, url.clone(), source, referer.clone()).await;
    match ssrf::send_public_get(&state.guarded_http, request).await {
        Ok(response) if matches!(response.status().as_u16(), 403 | 503) => {
            let retry_ref = Some(format!(
                "{}://{}/",
                url.scheme(),
                url.host_str().unwrap_or_default()
            ));
            let retry_req = build_image_request(state, url, source, retry_ref).await;
            match ssrf::send_public_get(&state.guarded_http, retry_req).await {
                Ok(resp2) => streamed_raster_response(resp2, MAX_IMAGE_BYTES, cache_control).await,
                Err(_) => streamed_raster_response(response, MAX_IMAGE_BYTES, cache_control).await,
            }
        }
        Ok(response) => streamed_raster_response(response, MAX_IMAGE_BYTES, cache_control).await,
        Err(_) => err_json(StatusCode::BAD_GATEWAY, "Upstream image request failed", None, None),
    }
}

async fn streamed_raster_response(
    response: reqwest::Response,
    limit: usize,
    cache_control: &'static str,
) -> Response {
    if !response.status().is_success() {
        return err_json(
            StatusCode::BAD_GATEWAY,
            &format!("Upstream answered {}", response.status()),
            None,
            None,
        );
    }
    match RasterImage::stream_response(response, limit, cache_control).await {
        Ok(resp) => resp,
        Err(RasterError::TooLarge) => err_json(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Upstream image exceeds the size limit",
            None,
            None,
        ),
        Err(RasterError::Unsupported) => err_json(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Upstream response is not a supported raster image",
            None,
            None,
        ),
        Err(RasterError::ReadFailed) => err_json(
            StatusCode::BAD_GATEWAY,
            "Failed reading the upstream image",
            None,
            None,
        ),
    }
}

async fn fetch_source_image(
    state: &AppState,
    raw_url: &str,
    source: Option<&str>,
    referer: Option<String>,
) -> Result<RasterImage, Response> {
    if let Some(request) = url::Url::parse(raw_url)
        .ok()
        .as_ref()
        .and_then(|url| state.engines.suwayomi_image_request(url))
    {
        let response = request.send().await.map_err(|_| {
            err_json(StatusCode::BAD_GATEWAY, "Configured image service is unavailable", None, None)
        })?;
        return raster_response(response, MAX_IMAGE_BYTES).await;
    }
    let url = ssrf::validate_public_http_url(raw_url).await
        .map_err(|message| err_json(StatusCode::BAD_REQUEST, &message, None, None))?;
    let request = build_image_request(state, url.clone(), source, referer).await;
    match ssrf::send_public_get(&state.guarded_http, request).await {
        Ok(response) if matches!(response.status().as_u16(), 403 | 503) => {
            let retry_ref = Some(format!(
                "{}://{}/",
                url.scheme(),
                url.host_str().unwrap_or_default()
            ));
            let retry_req = build_image_request(state, url, source, retry_ref).await;
            match ssrf::send_public_get(&state.guarded_http, retry_req).await {
                Ok(resp2) => raster_response(resp2, MAX_IMAGE_BYTES).await,
                Err(_) => raster_response(response, MAX_IMAGE_BYTES).await,
            }
        }
        Ok(response) => raster_response(response, MAX_IMAGE_BYTES).await,
        Err(_) => Err(err_json(StatusCode::BAD_GATEWAY, "Upstream image request failed", None, None)),
    }
}

pub(super) async fn fetch_raster_image(client: &reqwest::Client, req: reqwest::RequestBuilder, limit: usize) -> Result<RasterImage, Response> {
    let response = ssrf::send_public_get(client, req).await.map_err(|_| {
        err_json(StatusCode::BAD_GATEWAY, "Upstream image request failed", None, None)
    })?;
    raster_response(response, limit).await
}

async fn raster_response(response: reqwest::Response, limit: usize) -> Result<RasterImage, Response> {
    if !response.status().is_success() {
        return Err(err_json(StatusCode::BAD_GATEWAY, &format!("Upstream answered {}", response.status()), None, None));
    }
    match RasterImage::read_response(response, limit).await {
        Ok(image) => Ok(image),
        Err(RasterError::TooLarge) => Err(err_json(StatusCode::PAYLOAD_TOO_LARGE, "Upstream image exceeds the size limit", None, None)),
        Err(RasterError::Unsupported) => Err(err_json(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Upstream response is not a supported raster image", None, None)),
        Err(RasterError::ReadFailed) => Err(err_json(StatusCode::BAD_GATEWAY, "Failed reading the upstream image", None, None)),
    }
}

#[derive(Deserialize)]
struct TitleMetaQuery {
    title: String,
    kind: Option<String>,
    anilist_id: Option<i64>,
    manga_id: Option<String>,
}

async fn get_anime_metadata(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TitleMetaQuery>,
) -> Json<Value> {
    let kind = q.kind.as_deref().unwrap_or("manga");
    let mut resolved_anilist_id = q.anilist_id;
    let mut resolved_mal_id: Option<i64> = None;

    if resolved_anilist_id.is_none() {
        if let Some(mid) = q.manga_id.clone().filter(|s| !s.trim().is_empty()) {
            let uid = current_user_id(&state, &headers);
            let db_path = state.config.db_path.clone();
            let (ov_id, link_al, link_mal) = tokio::task::spawn_blocking(move || {
                let Ok(conn) = db::open_db(&db_path) else {
                    return (None, None, None);
                };
                let ov_id: Option<i64> = if let Some(ref u) = uid {
                    conn.query_row(
                        "SELECT anilist_id FROM manga_overrides WHERE manga_id = ?1 AND (user_id = ?2 OR user_id IS NULL) ORDER BY user_id DESC LIMIT 1",
                        rusqlite::params![mid, u],
                        |r| r.get(0),
                    )
                    .ok()
                    .flatten()
                } else {
                    conn.query_row(
                        "SELECT anilist_id FROM manga_overrides WHERE manga_id = ?1 AND user_id IS NULL LIMIT 1",
                        rusqlite::params![mid],
                        |r| r.get(0),
                    )
                    .ok()
                    .flatten()
                };
                let mut link_al: Option<i64> = None;
                let mut link_mal: Option<i64> = None;
                if let Some(ref u) = uid {
                    if let Ok(mut stmt) = conn.prepare(
                        "SELECT tracker, tracker_media_id FROM tracker_links WHERE user_id = ?1 AND manga_id = ?2",
                    ) {
                        if let Ok(rows) = stmt.query_map(rusqlite::params![u, mid], |r| {
                            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                        }) {
                            for (tr, tid) in rows.flatten() {
                                if let Ok(n) = tid.parse::<i64>() {
                                    if tr.eq_ignore_ascii_case("ANILIST") {
                                        link_al = Some(n);
                                    } else if tr.eq_ignore_ascii_case("MYANIMELIST") {
                                        link_mal = Some(n);
                                    }
                                }
                            }
                        }
                    }
                }
                (ov_id, link_al, link_mal)
            })
            .await
            .unwrap_or((None, None, None));

            if ov_id == Some(0) {
                return ok_json(Value::Null);
            }
            resolved_anilist_id = ov_id.or(link_al);
            resolved_mal_id = link_mal;
        }
    }

    let meta = state
        .anilist
        .fetch_metadata_with_mal(&q.title, kind, resolved_anilist_id, resolved_mal_id)
        .await;
    ok_json(meta.unwrap_or(Value::Null))
}

async fn search_title_metadata(
    State(state): State<AppState>,
    Query(q): Query<TitleMetaQuery>,
) -> Json<Value> {
    let kind = q.kind.as_deref().unwrap_or("manga");
    let items = state.anilist.search_metadata(&q.title, kind).await;
    ok_json(Value::Array(items))
}

#[derive(Deserialize)]
struct RelationsQuery {
    anilist_id: i64,
}

async fn get_title_relations(
    State(state): State<AppState>,
    Query(q): Query<RelationsQuery>,
) -> Json<Value> {
    let rel = state.anilist.fetch_relations(q.anilist_id).await;
    ok_json(rel.unwrap_or(Value::Null))
}

// â”€â”€â”€ Cache / Thumbnails â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[derive(Deserialize)]
struct ThumbnailQuery {
    w: Option<u32>,
    v: Option<String>,
}

pub(crate) fn cover_cache_control(requested_version: Option<&str>, served_version: &str) -> &'static str {
    match requested_version.map(str::trim) {
        Some(v) if !v.is_empty() && !served_version.is_empty() && v == served_version => {
            "private, max-age=31536000, immutable"
        }
        _ => "private, max-age=86400",
    }
}

pub(super) fn spawn_cover_cache_if_missing(state: AppState, manga_id: String) {
    tokio::spawn(async move {
        let db_path = state.config.db_path.clone();
        let thumbs_dir = state.config.thumbnails_dir.clone();
        let mid = manga_id.clone();
        let already_cached = tokio::task::spawn_blocking(move || -> bool {
            let Ok(conn) = db::open_db(&db_path) else {
                return false;
            };
            let rel: Option<String> = conn
                .query_row(
                    "SELECT thumbnail_url FROM caches WHERE manga_id = ?1",
                    params![&mid],
                    |r| r.get(0),
                )
                .optional()
                .ok()
                .flatten();
            rel.and_then(|r| Path::new(&r).file_name().map(|n| thumbs_dir.join(n)))
                .is_some_and(|p| p.is_file())
        })
        .await
        .unwrap_or(false);
        if already_cached {
            return;
        }
        if let Ok((image, raw_url)) = fetch_thumbnail(&state, &manga_id, false).await {
            let _ = cache_thumbnail(&state, &manga_id, &raw_url, &image).await;
        }
    });
}

async fn get_thumbnail(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(manga_id): AxumPath<String>,
    Query(q): Query<ThumbnailQuery>,
) -> Response {
    let uid = current_user_id(&state, &headers);
    let db_path = state.config.db_path.clone();
    let thumbs_dir = state.config.thumbnails_dir.clone();
    let width = q.w;
    let mid1 = manga_id.clone();

    let resolved = tokio::task::spawn_blocking(move || -> Option<(PathBuf, String)> {
        let conn = db::open_db(&db_path).ok()?;
        let override_row: Option<(String, Option<String>)> = if let Some(u) = uid.as_deref() {
            conn.query_row(
                "SELECT cover_path, updated_at FROM manga_overrides WHERE manga_id = ?1 AND user_id = ?2 AND cover_path IS NOT NULL",
                params![&mid1, u],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .optional()
            .ok()
            .flatten()
        } else {
            conn.query_row(
                "SELECT cover_path, updated_at FROM manga_overrides WHERE manga_id = ?1 AND user_id IS NULL AND cover_path IS NOT NULL",
                params![&mid1],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .optional()
            .ok()
            .flatten()
        };
        let (rel, served_version) = if let Some((path_rel, updated)) = override_row {
            (
                path_rel,
                format!("custom-{}", updated.unwrap_or_default()),
            )
        } else {
            let cache_row: Option<(String, Option<String>)> = conn
                .query_row(
                    "SELECT thumbnail_url, sha256_url FROM caches WHERE manga_id = ?1",
                    params![&mid1],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
                )
                .optional()
                .ok()
                .flatten();
            let (path_rel, sha) = cache_row?;
            (path_rel, sha.unwrap_or_default())
        };
        let name = Path::new(&rel).file_name()?.to_str()?;
        if name.is_empty()
            || name.contains("..")
            || name.contains('/')
            || name.contains('\\')
        {
            return None;
        }
        let canonical_dir = std::fs::canonicalize(&thumbs_dir).ok()?;
        let check_in_dir = |candidate: PathBuf| -> Option<PathBuf> {
            let canonical = std::fs::canonicalize(&candidate).ok()?;
            (canonical.starts_with(&canonical_dir) && canonical.is_file()).then_some(canonical)
        };
        if let Some(w) = width.filter(|&w| (16..=4096).contains(&w)) {
            if let Some(resized) = check_in_dir(thumbs_dir.join(format!("{name}.w{w}.webp"))) {
                return Some((resized, served_version));
            }
        }
        check_in_dir(thumbs_dir.join(name)).map(|base| (base, served_version))
    })
    .await
    .ok()
    .flatten();

    if let Some((path, served_version)) = resolved {
        if let Ok(image) =
            RasterImage::read_file_in_dir(&state.config.thumbnails_dir, &path, MAX_IMAGE_BYTES).await
        {
            return image.into_response(cover_cache_control(q.v.as_deref(), &served_version));
        }
    }

    // Do not run a slow live source scrape inline on the hot `<img>` GET path: a broken
    // cover in a newly imported library would otherwise hold an HTTP/1.1 slot for up to
    // 90s and starve page navigations. `POST /api/cache/sync/:id` still refreshes via the
    // source on demand.
    match fetch_thumbnail(&state, &manga_id, false).await {
        Ok((image, raw_url)) => {
            // Persist to disk so future opens (including offline) serve directly from disk.
            let sha = cache_thumbnail(&state, &manga_id, &raw_url, &image)
                .await
                .unwrap_or_default();
            image.into_response(cover_cache_control(q.v.as_deref(), &sha))
        }
        Err(response) => response,
    }
}

const HISTORY_THUMB_EXTENSIONS: &[&str] = &["jpg", "png", "webp", "avif", "gif"];

pub(crate) fn history_thumbnail_key(source_id: &str, manga_slug: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"history-cover\0");
    hasher.update(source_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(manga_slug.as_bytes());
    crate::crypto::hex_lower(&hasher.finalize())
}

pub(crate) fn find_cached_history_thumbnail(
    dir: &Path,
    key: &str,
    width: Option<u32>,
) -> Option<PathBuf> {
    let valid_width = width.filter(|&w| (16..=4096).contains(&w));
    for ext in HISTORY_THUMB_EXTENSIONS {
        let base = dir.join(format!("{key}.{ext}"));
        if let Some(w) = valid_width {
            let resized = dir.join(format!("{key}.{ext}.w{w}.webp"));
            if resized.is_file() {
                return Some(resized);
            }
        }
        if base.is_file() {
            return Some(base);
        }
    }
    None
}

pub(crate) async fn write_cached_history_thumbnail(
    dir: &Path,
    key: &str,
    image: &RasterImage,
) -> std::io::Result<PathBuf> {
    tokio::fs::create_dir_all(dir).await?;
    let ext = image.kind.extension();
    let dest = dir.join(format!("{key}.{ext}"));
    let tmp = dir.join(format!("{key}.{}.{ext}.tmp", db::new_id()));
    tokio::fs::write(&tmp, &image.bytes).await?;
    if let Err(err) = tokio::fs::rename(&tmp, &dest).await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(err);
    }
    for other_ext in HISTORY_THUMB_EXTENSIONS {
        if *other_ext != ext {
            let stale = dir.join(format!("{key}.{other_ext}"));
            let _ = tokio::fs::remove_file(stale).await;
        }
    }
    Ok(dest)
}

async fn fetch_and_cache_history_thumbnail(
    state: &AppState,
    source_id: &str,
    manga_slug: &str,
    hint_url: Option<&str>,
    hint_source_manga_id: Option<&str>,
) -> Result<RasterImage, Response> {
    let db_path = state.config.db_path.clone();
    let thumbs_dir = state.config.thumbnails_dir.clone();
    let s_lookup = source_id.to_string();
    let m_lookup = manga_slug.to_string();
    let (manga_cached_file, db_thumb_url, db_source_manga_id) = tokio::task::spawn_blocking(
        move || -> (Option<PathBuf>, Option<String>, Option<String>) {
            let Ok(conn) = db::open_db(&db_path) else {
                return (None, None, None);
            };
            let manga_cached_file = conn
                .query_row(
                    "SELECT c.thumbnail_url
                     FROM mangas m
                     JOIN caches c ON c.manga_id = m.id
                     WHERE m.source = ?1 AND m.slug = ?2
                     LIMIT 1",
                    params![&s_lookup, &m_lookup],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .ok()
                .flatten()
                .and_then(|rel| Path::new(&rel).file_name().map(|n| thumbs_dir.join(n)))
                .filter(|p| p.is_file());

            let db_thumb_url = conn
                .query_row(
                    "SELECT thumbnail_url FROM histories
                     WHERE source = ?1 AND manga_slug = ?2
                       AND thumbnail_url IS NOT NULL AND thumbnail_url != ''
                     ORDER BY last_read DESC LIMIT 1",
                    params![&s_lookup, &m_lookup],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .ok()
                .flatten()
                .or_else(|| {
                    conn.query_row(
                        "SELECT thumbnail_url FROM mangas
                         WHERE source = ?1 AND slug = ?2
                           AND thumbnail_url IS NOT NULL AND thumbnail_url != ''
                         LIMIT 1",
                        params![&s_lookup, &m_lookup],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()
                    .ok()
                    .flatten()
                });

            let db_source_manga_id = conn
                .query_row(
                    "SELECT source_manga_id FROM histories
                     WHERE source = ?1 AND manga_slug = ?2
                       AND source_manga_id IS NOT NULL AND source_manga_id != ''
                     ORDER BY last_read DESC LIMIT 1",
                    params![&s_lookup, &m_lookup],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .ok()
                .flatten();

            (manga_cached_file, db_thumb_url, db_source_manga_id)
        },
    )
    .await
    .unwrap_or((None, None, None));

    let history_dir = state.config.thumbnails_dir.join("history");
    let key = history_thumbnail_key(source_id, manga_slug);

    if let Some(cached_path) = manga_cached_file {
        if let Ok(image) =
            RasterImage::read_file_in_dir(&state.config.thumbnails_dir, &cached_path, MAX_IMAGE_BYTES)
                .await
        {
            let _ = write_cached_history_thumbnail(&history_dir, &key, &image).await;
            return Ok(image);
        }
    }

    let stored_url = hint_url
        .map(str::trim)
        .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
        .map(ToString::to_string)
        .or_else(|| {
            db_thumb_url
                .as_deref()
                .map(str::trim)
                .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
                .map(ToString::to_string)
        });

    let mut first_err: Option<Response> = None;
    if let Some(ref raw_url) = stored_url {
        match fetch_source_image(state, raw_url, Some(source_id), None).await {
            Ok(image) => {
                let _ = write_cached_history_thumbnail(&history_dir, &key, &image).await;
                return Ok(image);
            }
            Err(resp) => first_err = Some(resp),
        }
    }

    // Stored URL failed (e.g., stopped/re-ported Suwayomi, expired signed CDN URL, or missing):
    // ask the source for a fresh cover URL and persist both the image and repaired URL.
    let lookup_primary = hint_source_manga_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or(db_source_manga_id)
        .unwrap_or_else(|| manga_slug.to_string());

    let mut fresh_url = fetch_fresh_source_thumbnail_url(state, source_id, &lookup_primary).await;
    if fresh_url.is_none() && lookup_primary != manga_slug {
        fresh_url = fetch_fresh_source_thumbnail_url(state, source_id, manga_slug).await;
    }

    if let Some(fresh) = fresh_url {
        if let Ok(image) = fetch_source_image(state, &fresh, Some(source_id), None).await {
            let _ = write_cached_history_thumbnail(&history_dir, &key, &image).await;
            if stored_url.as_deref() != Some(fresh.as_str()) {
                let db_path_u = state.config.db_path.clone();
                let s_u = source_id.to_string();
                let m_u = manga_slug.to_string();
                let url_u = fresh.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    if let Ok(conn) = db::open_db(&db_path_u) {
                        let _ = conn.execute(
                            "UPDATE histories SET thumbnail_url = ?1 WHERE source = ?2 AND manga_slug = ?3",
                            params![url_u, s_u, m_u],
                        );
                    }
                })
                .await;
            }
            return Ok(image);
        }
    }

    Err(first_err
        .unwrap_or_else(|| err_json(StatusCode::NOT_FOUND, "Thumbnail not found", Some("NOT_FOUND"), None)))
}

pub(super) fn warm_history_thumbnail_bg(
    state: AppState,
    source_id: String,
    manga_slug: String,
    hint_url: Option<String>,
    hint_source_manga_id: Option<String>,
) {
    tokio::spawn(async move {
        let key = history_thumbnail_key(&source_id, &manga_slug);
        let history_dir = state.config.thumbnails_dir.join("history");
        if find_cached_history_thumbnail(&history_dir, &key, None).is_some() {
            return;
        }
        {
            let mut inflight = state.history_thumb_inflight.lock().await;
            if !inflight.insert(key.clone()) {
                return;
            }
        }
        let _ = fetch_and_cache_history_thumbnail(
            &state,
            &source_id,
            &manga_slug,
            hint_url.as_deref(),
            hint_source_manga_id.as_deref(),
        )
        .await;
        let mut inflight = state.history_thumb_inflight.lock().await;
        inflight.remove(&key);
    });
}

async fn get_history_thumbnail(
    State(state): State<AppState>,
    AxumPath((source_id, manga_slug)): AxumPath<(String, String)>,
    Query(q): Query<ThumbnailQuery>,
) -> Response {
    if source_id.is_empty()
        || manga_slug.is_empty()
        || source_id.len() > 128
        || manga_slug.len() > 512
    {
        return err_json(
            StatusCode::NOT_FOUND,
            "Thumbnail not found",
            Some("NOT_FOUND"),
            None,
        );
    }
    let history_dir = state.config.thumbnails_dir.join("history");
    let key = history_thumbnail_key(&source_id, &manga_slug);
    let width = q.w;
    let cached_path = tokio::task::spawn_blocking(move || {
        find_cached_history_thumbnail(&history_dir, &key, width)
    })
    .await
    .ok()
    .flatten();

    if let Some(path) = cached_path {
        if let Ok(image) =
            RasterImage::read_file_in_dir(&state.config.thumbnails_dir, &path, MAX_IMAGE_BYTES).await
        {
            return image.into_response(cover_cache_control(q.v.as_deref(), ""));
        }
    }

    match fetch_and_cache_history_thumbnail(&state, &source_id, &manga_slug, None, None).await {
        Ok(image) => image.into_response(cover_cache_control(q.v.as_deref(), "")),
        Err(response) => response,
    }
}

async fn fetch_fresh_source_thumbnail_url(
    state: &AppState,
    source_id: &str,
    slug: &str,
) -> Option<String> {
    let candidate = if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        state
            .engines
            .anime_source_details(raw_id, slug)
            .await
            .ok()
            .and_then(|v| v.get("thumbnail_url").and_then(|u| u.as_str()).map(ToString::to_string))
    } else if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        state
            .engines
            .suwayomi_source_details(raw_id, slug)
            .await
            .ok()
            .and_then(|v| v.get("thumbnail_url").and_then(|u| u.as_str()).map(ToString::to_string))
    } else if let Ok(spec) = state.resolve_source(source_id).await {
        let from_thumb = state
            .sandbox
            .call(&spec, "getMangaThumbnail", vec![json!(slug)])
            .await
            .ok()
            .and_then(|v| v.as_str().map(ToString::to_string))
            .filter(|u| u.starts_with("http://") || u.starts_with("https://"));
        if from_thumb.is_some() {
            from_thumb
        } else {
            state
                .sandbox
                .call(&spec, "getMangaDetails", vec![json!(slug)])
                .await
                .ok()
                .and_then(|v| v.get("thumbnail_url").and_then(|u| u.as_str()).map(ToString::to_string))
        }
    } else {
        None
    };
    candidate
        .map(|s| s.trim().to_string())
        .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
}

async fn fetch_thumbnail(
    state: &AppState,
    manga_id: &str,
    allow_source_refresh: bool,
) -> Result<(RasterImage, String), Response> {
    let db_path = state.config.db_path.clone();
    let id = manga_id.to_string();
    let (raw_url, source, slug) = tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        conn.query_row(
            "SELECT thumbnail_url, source, slug FROM mangas WHERE id = ?1",
            params![id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()
    })
    .await
    .map_err(|_| err_json(StatusCode::INTERNAL_SERVER_ERROR, "Cover lookup failed", None, None))?
    .map_err(|_| err_json(StatusCode::INTERNAL_SERVER_ERROR, "Cover lookup failed", None, None))?
    .ok_or_else(|| err_json(StatusCode::NOT_FOUND, "Manga not found", None, None))?;

    let stored_valid = raw_url.starts_with("http://") || raw_url.starts_with("https://");
    let first_err = if stored_valid {
        match fetch_source_image(state, &raw_url, Some(&source), None).await {
            Ok(image) => return Ok((image, raw_url)),
            Err(resp) => Some(resp),
        }
    } else {
        None
    };

    if allow_source_refresh {
        if let Some(fresh_url) = fetch_fresh_source_thumbnail_url(state, &source, &slug).await {
            if !stored_valid || fresh_url != raw_url {
                if let Ok(image) = fetch_source_image(state, &fresh_url, Some(&source), None).await {
                    let db_path_u = state.config.db_path.clone();
                    let mid_u = manga_id.to_string();
                    let url_u = fresh_url.clone();
                    let now_u = db::now_iso();
                    let _ = tokio::task::spawn_blocking(move || {
                        if let Ok(conn) = db::open_db(&db_path_u) {
                            let _ = conn.execute(
                                "UPDATE mangas SET thumbnail_url = ?1, updated_at = ?2 WHERE id = ?3",
                                params![url_u, now_u, mid_u],
                            );
                        }
                    })
                    .await;
                    return Ok((image, fresh_url));
                }
            }
        }
    }

    Err(first_err.unwrap_or_else(|| err_json(StatusCode::NOT_FOUND, "Thumbnail not found", None, None)))
}

async fn cache_thumbnail(state: &AppState, manga_id: &str, _raw_url: &str, image: &RasterImage) -> Result<String, Response> {
    let sha_hex = crate::crypto::hex_lower(&Sha256::digest(&image.bytes));
    let filename = format!("{sha_hex}.{}", image.kind.extension());
    let cover_dir = &state.config.thumbnails_dir;
    tokio::fs::create_dir_all(cover_dir).await
        .map_err(|_| err_json(StatusCode::INTERNAL_SERVER_ERROR, "Could not create cover directory", None, None))?;
    let dest = cover_dir.join(&filename);
    // Write atomically via temp file + rename so concurrent cover reads never see partial bytes.
    if !dest.is_file() {
        let tmp = cover_dir.join(format!("{filename}.{}.tmp", db::new_id()));
        tokio::fs::write(&tmp, &image.bytes)
            .await
            .map_err(|_| err_json(StatusCode::INTERNAL_SERVER_ERROR, "Could not write cover", None, None))?;
        if let Err(_) = tokio::fs::rename(&tmp, &dest).await {
            let _ = tokio::fs::remove_file(&tmp).await;
            if !dest.is_file() {
                return Err(err_json(StatusCode::INTERNAL_SERVER_ERROR, "Could not write cover", None, None));
            }
        }
    }
    let rel = format!("/cache-assets/{filename}");
    let db_path = state.config.db_path.clone();
    let now = db::now_iso();
    let sha_db = sha_hex.clone();
    let manga_id = manga_id.to_string();
    let result = tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        conn.execute(
            "INSERT INTO caches (manga_id, thumbnail_url, sha256_url, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(manga_id) DO UPDATE SET thumbnail_url = excluded.thumbnail_url, sha256_url = excluded.sha256_url, updated_at = excluded.updated_at",
            params![manga_id, rel, sha_db, now],
        )
    }).await;
    if !matches!(result, Ok(Ok(_))) {
        return Err(err_json(StatusCode::INTERNAL_SERVER_ERROR, "Could not save cover metadata", None, None));
    }
    Ok(sha_hex)
}

async fn sync_thumbnail(
    State(state): State<AppState>,
    AxumPath(manga_id): AxumPath<String>,
) -> Response {
    let (image, raw_url) = match fetch_thumbnail(&state, &manga_id, true).await {
        Ok(result) => result,
        Err(response) => return response,
    };
    match cache_thumbnail(&state, &manga_id, &raw_url, &image).await {
        Ok(sha) => {
            let encoded_id: String =
                url::form_urlencoded::byte_serialize(manga_id.as_bytes()).collect();
            ok_json(json!({
                "cached": true,
                "updated": true,
                "sha256": sha,
                "hostedUrl": format!("/api/cache/thumbnail/{encoded_id}"),
            }))
            .into_response()
        }
        Err(response) => response,
    }
}

async fn cache_asset(State(state): State<AppState>, AxumPath(filename): AxumPath<String>) -> Response {
    let mut parts = Path::new(&filename).components();
    if !matches!((parts.next(), parts.next()), (Some(std::path::Component::Normal(_)), None))
        || filename.contains(['/', '\\', ':'])
    {
        return err_json(StatusCode::NOT_FOUND, "Cover not found", None, None);
    }
    let path = state.config.thumbnails_dir.join(filename);
    match RasterImage::read_file_in_dir(&state.config.thumbnails_dir, &path, MAX_IMAGE_BYTES).await {
        Ok(image) => image.into_response("private, max-age=86400"),
        Err(_) => err_json(StatusCode::NOT_FOUND, "Cover not found", None, None),
    }
}


async fn get_cache_status(State(state): State<AppState>, AxumPath(manga_id): AxumPath<String>) -> Response {
    let db_path = state.config.db_path.clone();
    let row = tokio::task::spawn_blocking(move || -> Option<Value> {
        let conn = db::open_db(&db_path).ok()?;
        conn.query_row(
            "SELECT manga_id, thumbnail_url, sha256_url, updated_at FROM caches WHERE manga_id = ?1",
            params![&manga_id],
            |r| {
                Ok(json!({
                    "cached": true,
                    "manga_id": r.get::<_, String>(0)?,
                    "thumbnail_url": r.get::<_, Option<String>>(1)?,
                    "sha256_url": r.get::<_, Option<String>>(2)?,
                    "updated_at": r.get::<_, Option<String>>(3)?,
                }))
            },
        )
        .ok()
    })
    .await
    .ok()
    .flatten();
    ok_json(row.unwrap_or_else(|| json!({ "cached": false }))).into_response()
}


async fn get_legacy_thumbnail(
    State(state): State<AppState>,
    AxumPath((source_id, manga_id)): AxumPath<(String, String)>,
) -> Response {
    if source_id.is_empty() || manga_id.is_empty() || source_id.len() > 128 || manga_id.len() > 512 {
        return err_json(StatusCode::NOT_FOUND, "Thumbnail not found", Some("NOT_FOUND"), None);
    }
    let db_path = state.config.db_path.clone();
    let s_lookup = source_id.clone();
    let m_lookup = manga_id.clone();
    let mut source_url = tokio::task::spawn_blocking(move || -> Option<String> {
        let conn = db::open_db(&db_path).ok()?;
        conn.query_row(
            "SELECT thumbnail_url FROM mangas WHERE source = ?1 AND slug = ?2 LIMIT 1",
            rusqlite::params![&s_lookup, &m_lookup],
            |r| r.get::<_, Option<String>>(0),
        )
        .ok()
        .flatten()
    })
    .await
    .ok()
    .flatten();

    if !source_url
        .as_deref()
        .is_some_and(|u| u.starts_with("http://") || u.starts_with("https://"))
    {
        if let Ok(spec) = state.resolve_source(&source_id).await {
            if let Ok(val) = state
                .sandbox
                .call(&spec, "fetchMangaDetails", vec![json!(manga_id)])
                .await
            {
                if let Some(u) = val
                    .get("thumbnail_url")
                    .or_else(|| val.get("cover"))
                    .and_then(|v| v.as_str())
                {
                    source_url = Some(u.to_string());
                }
            }
        }
    }

    let Some(url) = source_url.filter(|u| u.starts_with("http://") || u.starts_with("https://")) else {
        return err_json(StatusCode::NOT_FOUND, "Thumbnail not found", Some("NOT_FOUND"), None);
    };
    let mut loc = String::from("/api/source/image-proxy?");
    loc.push_str(
        &url::form_urlencoded::Serializer::new(String::new())
            .append_pair("url", &url)
            .append_pair("source_id", &source_id)
            .finish(),
    );
    axum::response::Redirect::temporary(&loc).into_response()
}


pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/source/image-proxy", get(image_proxy))
        .route("/api/source/media-proxy", get(media_proxy).head(media_proxy))
        .route("/api/source/anime-metadata", get(get_anime_metadata))
        .route("/api/source/title-metadata/search", get(search_title_metadata))
        .route("/api/source/title-metadata/relations", get(get_title_relations))
        .route("/api/cache/thumbnail/{manga_id}", get(get_thumbnail))
        .route(
            "/api/cache/history-thumbnail/{source_id}/{manga_slug}",
            get(get_history_thumbnail),
        )
        .route(
            "/api/cache/legacy-thumbnail/{source_id}/{manga_id}",
            get(get_legacy_thumbnail),
        )
        .route("/api/cache/sync/{manga_id}", post(sync_thumbnail))
        .route("/api/cache/status/{manga_id}", get(get_cache_status))
        .route("/cache-assets/{filename}", get(cache_asset))
}
