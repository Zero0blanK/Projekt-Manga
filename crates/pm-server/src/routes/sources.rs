//! Source listing, capabilities, browse/search/details/pages/streams, updates, browser sessions, and URL-key resolution.

#[allow(unused_imports)]
use super::prelude::*;
use crate::media_proxy::{MediaTicket, MediaTicketAudioTrack, MediaTicketKind};
use crate::sandbox_pool::{BrowserSessionRecord, StoredCookie};
async fn get_sources(State(state): State<AppState>) -> Response {
    let db_path = state.config.db_path.clone();
    let specs = tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::list_installed_source_specs(&conn)
    })
    .await
    .ok()
    .and_then(|r| r.ok())
    .unwrap_or_default();

    let mut list: Vec<Value> = specs
        .into_iter()
        .map(|s| {
            json!({
                "id": s.source_key,
                "name": s.name,
                "lang": s.lang,
                "base_url": s.base_url,
                "isNSFW": s.is_nsfw,
                "kind": s.kind,
                "provider": "extension",
                "icon_url": format!("/api/extensions/installed/{}/icon", s.installed_id),
            })
        })
        .collect();

    // Append live Anime Engine (`aniyomi-*`) and Suwayomi (`suwayomi-*`) sources when running.
    let (mut anime_srcs, mut suw_srcs) = tokio::join!(
        state.engines.list_anime_sources(),
        state.engines.list_suwayomi_sources()
    );

    // Enrich APK sources that lack an explicit icon_url/repo using enabled aniyomi/mihon repositories.
    let db_path_repos = state.config.db_path.clone();
    let repo_urls: Vec<(String, String)> = tokio::task::spawn_blocking(move || {
        let Ok(conn) = db::open_db(&db_path_repos) else {
            return vec![];
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT format, url FROM extension_repositories WHERE enabled = 1 AND format IN ('aniyomi', 'mihon') ORDER BY added_at ASC",
        ) else {
            return vec![];
        };
        stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .ok()
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
            .collect()
    })
    .await
    .unwrap_or_default();

    let first_aniyomi_repo = repo_urls
        .iter()
        .find(|(fmt, _)| fmt == "aniyomi")
        .map(|(_, url)| url.as_str());
    let first_mihon_repo = repo_urls
        .iter()
        .find(|(fmt, _)| fmt == "mihon")
        .map(|(_, url)| url.as_str());

    for src in &mut anime_srcs {
        if let Some(obj) = src.as_object_mut() {
            if obj.get("repo").and_then(|v| v.as_str()).is_none() {
                if let Some(repo) = first_aniyomi_repo {
                    obj.insert("repo".to_string(), json!(repo));
                }
            }
            if obj.get("icon_url").and_then(|v| v.as_str()).is_none() {
                if let (Some(repo), Some(pkg)) = (
                    obj.get("repo").and_then(|v| v.as_str()),
                    obj.get("pkg").and_then(|v| v.as_str()).filter(|s| !s.is_empty()),
                ) {
                    if let Some(icon) = extensions::resolve_apk_icon_url(repo, &Value::Null, pkg) {
                        obj.insert("icon_url".to_string(), json!(icon));
                    }
                }
            }
        }
    }
    for src in &mut suw_srcs {
        if let Some(obj) = src.as_object_mut() {
            if obj.get("repo").and_then(|v| v.as_str()).is_none() {
                if let Some(repo) = first_mihon_repo {
                    obj.insert("repo".to_string(), json!(repo));
                }
            }
            if obj.get("icon_url").and_then(|v| v.as_str()).is_none() {
                if let (Some(repo), Some(pkg)) = (
                    obj.get("repo").and_then(|v| v.as_str()),
                    obj.get("pkg").and_then(|v| v.as_str()).filter(|s| !s.is_empty()),
                ) {
                    if let Some(icon) = extensions::resolve_apk_icon_url(repo, &Value::Null, pkg) {
                        obj.insert("icon_url".to_string(), json!(icon));
                    }
                }
            }
        }
    }

    list.extend(anime_srcs);
    list.extend(suw_srcs);
    list.extend(torrents::list_torrent_sources(&state.config.data_dir));

    ok_json(Value::Array(list)).into_response()
}

async fn get_all_capabilities(State(state): State<AppState>) -> Response {
    let db_path = state.config.db_path.clone();
    let specs = match tokio::task::spawn_blocking(move || {
        let conn = db::open_db(&db_path)?;
        db::list_installed_source_specs(&conn)
    })
    .await
    {
        Ok(Ok(s)) => s,
        _ => vec![],
    };

    let mut out = HashMap::new();
    for spec in specs {
        if let Some(cached) = state.sandbox.read_cached_capabilities(&spec.source_code_hash) {
            out.insert(spec.source_key, cached);
        } else if let Ok(caps) = state.sandbox.call(&spec, "getCapabilities", vec![]).await {
            out.insert(spec.source_key, caps);
        }
    }
    let (anime_srcs, suw_srcs) = tokio::join!(
        state.engines.list_anime_sources(),
        state.engines.list_suwayomi_sources()
    );
    let torrent_srcs = torrents::list_torrent_sources(&state.config.data_dir);
    for s in anime_srcs.into_iter().chain(suw_srcs.into_iter()).chain(torrent_srcs.into_iter()) {
        if let Some(id) = s.get("id").and_then(|v| v.as_str()) {
            let latest = s.get("supportsLatest").and_then(|v| v.as_bool()).unwrap_or(true);
            let is_torrent = id.starts_with("torrent-");
            out.insert(
                id.to_string(),
                json!({
                    "latest": latest,
                    "search": true,
                    "filters": !is_torrent,
                    "languageFilter": false,
                    "urlSearch": false,
                    "nativePagination": !is_torrent,
                }),
            );
        }
    }
    ok_json(json!(out)).into_response()
}

async fn get_source_capabilities(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
) -> Response {
    if source_id.starts_with("torrent-") {
        return ok_json(json!({
            "latest": true,
            "search": true,
            "filters": false,
            "languageFilter": false,
            "urlSearch": false,
            "nativePagination": false,
        }))
        .into_response();
    }
    if source_id.starts_with("aniyomi-") {
        let srcs = state.engines.list_anime_sources().await;
        let latest = srcs
            .iter()
            .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(source_id.as_str()))
            .and_then(|s| s.get("supportsLatest").and_then(|v| v.as_bool()))
            .unwrap_or(true);
        return ok_json(json!({
            "latest": latest,
            "search": true,
            "filters": true,
            "languageFilter": false,
            "urlSearch": false,
            "nativePagination": true,
        }))
        .into_response();
    }
    if source_id.starts_with("suwayomi-") {
        let srcs = state.engines.list_suwayomi_sources().await;
        let latest = srcs
            .iter()
            .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(source_id.as_str()))
            .and_then(|s| s.get("supportsLatest").and_then(|v| v.as_bool()))
            .unwrap_or(true);
        return ok_json(json!({
            "latest": latest,
            "search": true,
            "filters": true,
            "languageFilter": false,
            "urlSearch": false,
            "nativePagination": true,
        }))
        .into_response();
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    match state.sandbox.call(&spec, "getCapabilities", vec![]).await {
        Ok(caps) => ok_json(caps).into_response(),
        Err(err) => source_err_response(err),
    }
}

#[derive(Deserialize)]
struct CatalogueQuery {
    category: Option<String>,
    cursor: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
    query: Option<String>,
    filters: Option<String>,
}

fn parse_filters(raw: Option<String>) -> Value {
    raw.and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}))
}

fn build_page_request(cursor: Option<&str>, limit: Option<i64>) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("limit".to_string(), json!(limit.unwrap_or(20)));
    if let Some(c) = cursor.filter(|s| !s.is_empty()) {
        map.insert("cursor".to_string(), json!(c));
    }
    Value::Object(map)
}

async fn engine_err_response(state: &AppState, source_id: &str, op: &str, msg: &str) -> Response {
    let lower = msg.to_ascii_lowercase();
    let explicit_challenge = lower.contains("cloudflare")
        || lower.contains("webview (kcef)")
        || lower.contains("challenge")
        || lower.contains("no browser check has been passed")
        || lower.contains("cf_clearance");
    let mut promoted_from_clearance = false;
    let (status, code) = if explicit_challenge {
        (StatusCode::FORBIDDEN, "CHALLENGE_REQUIRED")
    } else if lower.contains("timed out") || lower.contains("timeout") {
        (StatusCode::GATEWAY_TIMEOUT, "TIMEOUT")
    } else if lower.contains("429") || lower.contains("rate limit") {
        (StatusCode::TOO_MANY_REQUESTS, "RATE_LIMITED")
    } else if lower.contains("no longer has this source") || lower.contains("not found") {
        (StatusCode::NOT_FOUND, "NOT_FOUND")
    } else if state
        .engines
        .engine_asked_for_clearance_for_source(source_id)
        .await
    {
        promoted_from_clearance = true;
        (StatusCode::FORBIDDEN, "CHALLENGE_REQUIRED")
    } else {
        (StatusCode::BAD_GATEWAY, "UPSTREAM_ERROR")
    };
    state.source_health.record_outcome(source_id, op, Some(code));
    let out_msg = if promoted_from_clearance {
        "This site wants a Cloudflare check. Pass it once in the browser window the app opens, and try again."
    } else {
        msg
    };
    err_json(status, out_msg, Some(code), None)
}

async fn source_catalogue_page(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
    Query(q): Query<CatalogueQuery>,
) -> Response {
    let category = q.category.as_deref().filter(|s| !s.is_empty()).unwrap_or("latest");
    let filters = parse_filters(q.filters);
    if let Some(idx_id) = source_id.strip_prefix("torrent-") {
        return match torrents::browse_torrent_indexer(
            &state.guarded_http,
            &state.direct_http,
            &state.config.data_dir,
            idx_id,
            None,
        )
        .await
        {
            Ok(v) => ok_json(v).into_response(),
            Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        let mode = if category == "latest" { "latest" } else { "popular" };
        return match state
            .engines
            .anime_source_page(raw_id, mode, None, q.cursor.as_deref(), Some(&filters))
            .await
        {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        let mode = if category == "latest" { "LATEST" } else { "POPULAR" };
        return match state
            .engines
            .suwayomi_source_browse(raw_id, mode, None, q.cursor.as_deref(), Some(&filters))
            .await
        {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    let page_req = build_page_request(q.cursor.as_deref(), q.limit);
    let args = vec![json!(category), page_req, filters];
    match state.sandbox.call(&spec, "fetchMangaPage", args).await {
        Ok(v) => {
            state.source_health.record_outcome(&source_id, "browse", None);
            ok_json(v).into_response()
        }
        Err(err) => {
            state.source_health.record_outcome(
                &source_id,
                "browse",
                Some(err.code.as_deref().unwrap_or("UNCLASSIFIED")),
            );
            source_err_response(err)
        }
    }
}

async fn source_search_page(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
    Query(q): Query<CatalogueQuery>,
) -> Response {
    let query = q.query.as_deref().unwrap_or("");
    let filters = parse_filters(q.filters);
    if let Some(idx_id) = source_id.strip_prefix("torrent-") {
        return match torrents::browse_torrent_indexer(
            &state.guarded_http,
            &state.direct_http,
            &state.config.data_dir,
            idx_id,
            Some(query),
        )
        .await
        {
            Ok(v) => ok_json(v).into_response(),
            Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        return match state
            .engines
            .anime_source_page(raw_id, "search", Some(query), q.cursor.as_deref(), Some(&filters))
            .await
        {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        return match state
            .engines
            .suwayomi_source_browse(raw_id, "SEARCH", Some(query), q.cursor.as_deref(), Some(&filters))
            .await
        {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    let page_req = build_page_request(q.cursor.as_deref(), q.limit);
    let args = vec![json!(query), page_req, filters];
    match state.sandbox.call(&spec, "searchMangaPage", args).await {
        Ok(v) => {
            state.source_health.record_outcome(&source_id, "browse", None);
            ok_json(v).into_response()
        }
        Err(err) => {
            state.source_health.record_outcome(
                &source_id,
                "browse",
                Some(err.code.as_deref().unwrap_or("UNCLASSIFIED")),
            );
            source_err_response(err)
        }
    }
}

async fn source_manga_legacy(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
    Query(q): Query<CatalogueQuery>,
) -> Response {
    let filters = parse_filters(q.filters);
    if let Some(idx_id) = source_id.strip_prefix("torrent-") {
        return match torrents::browse_torrent_indexer(
            &state.guarded_http,
            &state.direct_http,
            &state.config.data_dir,
            idx_id,
            None,
        )
        .await
        {
            Ok(v) => ok_json(v.get("items").cloned().unwrap_or_else(|| Value::Array(vec![]))).into_response(),
            Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        let mode = if q.category.as_deref() == Some("latest") { "latest" } else { "popular" };
        return match state
            .engines
            .anime_source_page(raw_id, mode, None, None, Some(&filters))
            .await
        {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v.get("items").cloned().unwrap_or_else(|| Value::Array(vec![]))).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        let mode = if q.category.as_deref() == Some("latest") { "LATEST" } else { "POPULAR" };
        return match state
            .engines
            .suwayomi_source_browse(raw_id, mode, None, None, Some(&filters))
            .await
        {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v.get("items").cloned().unwrap_or_else(|| Value::Array(vec![]))).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    let pag = json!({ "limit": q.limit.unwrap_or(20), "offset": q.offset.unwrap_or(0) });
    match state
        .sandbox
        .call(&spec, "fetchManga", vec![json!(q.category), pag, filters])
        .await
    {
        Ok(v) => ok_json(v).into_response(),
        Err(err) => source_err_response(err),
    }
}

async fn source_search_legacy(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
    Query(q): Query<CatalogueQuery>,
) -> Response {
    let filters = parse_filters(q.filters);
    if let Some(idx_id) = source_id.strip_prefix("torrent-") {
        return match torrents::browse_torrent_indexer(
            &state.guarded_http,
            &state.direct_http,
            &state.config.data_dir,
            idx_id,
            q.query.as_deref(),
        )
        .await
        {
            Ok(v) => ok_json(v.get("items").cloned().unwrap_or_else(|| Value::Array(vec![]))).into_response(),
            Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        return match state
            .engines
            .anime_source_page(raw_id, "search", q.query.as_deref(), None, Some(&filters))
            .await
        {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v.get("items").cloned().unwrap_or_else(|| Value::Array(vec![]))).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        return match state
            .engines
            .suwayomi_source_browse(raw_id, "SEARCH", q.query.as_deref(), None, Some(&filters))
            .await
        {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v.get("items").cloned().unwrap_or_else(|| Value::Array(vec![]))).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    let pag = json!({ "limit": q.limit.unwrap_or(20), "offset": q.offset.unwrap_or(0) });
    match state
        .sandbox
        .call(&spec, "searchManga", vec![json!(q.query), pag, filters])
        .await
    {
        Ok(v) => ok_json(v).into_response(),
        Err(err) => source_err_response(err),
    }
}

async fn source_manga_details(
    State(state): State<AppState>,
    AxumPath((source_id, manga_id)): AxumPath<(String, String)>,
) -> Response {
    if let Some(idx_id) = source_id.strip_prefix("torrent-") {
        return match torrents::torrent_source_details(
            &state.direct_http,
            &state.config.data_dir,
            idx_id,
            &manga_id,
        )
        .await
        {
            Ok(v) => ok_json(v).into_response(),
            Err(msg) => err_json(StatusCode::BAD_GATEWAY, &msg, None, None),
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        return match state.engines.anime_source_details(raw_id, &manga_id).await {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        return match state.engines.suwayomi_source_details(raw_id, &manga_id).await {
            Ok(v) => {
                state.source_health.record_outcome(&source_id, "browse", None);
                ok_json(v).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    match state
        .sandbox
        .call(&spec, "fetchMangaDetails", vec![json!(manga_id)])
        .await
    {
        Ok(v) => ok_json(v).into_response(),
        Err(err) => source_err_response(err),
    }
}

async fn source_manga_thumbnail(
    State(state): State<AppState>,
    AxumPath((source_id, manga_id)): AxumPath<(String, String)>,
) -> Response {
    if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        return match state.engines.anime_source_details(raw_id, &manga_id).await {
            Ok(v) => {
                let thumb = v
                    .get("thumbnail_url")
                    .and_then(|t| t.as_str())
                    .unwrap_or("");
                ok_json(json!({ "thumbnail_url": thumb })).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        return match state.engines.suwayomi_source_details(raw_id, &manga_id).await {
            Ok(v) => {
                let thumb = v
                    .get("thumbnail_url")
                    .and_then(|t| t.as_str())
                    .unwrap_or("");
                ok_json(json!({ "thumbnail_url": thumb })).into_response()
            }
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    match state
        .sandbox
        .call(&spec, "fetchMangaThumbnail", vec![json!(manga_id)])
        .await
    {
        Ok(v) => ok_json(json!({ "thumbnail_url": v })).into_response(),
        Err(err) => source_err_response(err),
    }
}

#[derive(Deserialize)]
struct ChapterPagesQuery {
    manga_slug: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

async fn source_chapter_pages(
    State(state): State<AppState>,
    AxumPath((source_id, chapter_id)): AxumPath<(String, String)>,
    Query(q): Query<ChapterPagesQuery>,
) -> Response {
    if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        return match state.engines.suwayomi_source_pages(raw_id, &chapter_id).await {
            Ok(v) => ok_json(v).into_response(),
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    let pag = if q.limit.is_some() || q.offset.is_some() {
        json!({ "limit": q.limit, "offset": q.offset })
    } else {
        Value::Null
    };
    match state
        .sandbox
        .call(
            &spec,
            "fetchChapterPages",
            vec![json!(chapter_id), json!(q.manga_slug), pag],
        )
        .await
    {
        Ok(v) => ok_json(v).into_response(),
        Err(err) => source_err_response(err),
    }
}

#[derive(Deserialize)]
struct EpisodeStreamsQuery {
    manga_slug: Option<String>,
    first: Option<String>,
}

async fn source_episode_streams(
    State(state): State<AppState>,
    AxumPath((source_id, episode_id)): AxumPath<(String, String)>,
    Query(q): Query<EpisodeStreamsQuery>,
) -> Response {
    let mut val = if source_id.starts_with("torrent-") {
        match torrents::torrent_episode_streams(&episode_id) {
            Ok(v) => v,
            Err(msg) => return err_json(StatusCode::BAD_REQUEST, &msg, None, None),
        }
    } else if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        match state
            .engines
            .anime_source_videos(raw_id, &episode_id, q.first.as_deref() == Some("1"))
            .await
        {
            Ok(v) => v,
            Err(msg) => return engine_err_response(&state, &source_id, "browse", &msg).await,
        }
    } else {
        let spec = match state.resolve_source(&source_id).await {
            Ok(s) => s,
            Err(r) => return r,
        };
        let opts = if q.first.as_deref() == Some("1") {
            json!({ "firstOnly": true })
        } else {
            Value::Null
        };
        match state
            .sandbox
            .call(
                &spec,
                "fetchEpisodeStreams",
                vec![json!(episode_id), json!(q.manga_slug), opts],
            )
            .await
        {
            Ok(v) => v,
            Err(err) => return source_err_response(err),
        }
    };

    // Treat 0 streams as a clean 404 so fast-start & the player surface a clear error immediately.
    if val
        .get("streams")
        .and_then(|v| v.as_array())
        .is_none_or(|a| a.is_empty())
    {
        return err_json(
            StatusCode::NOT_FOUND,
            "No playable streams were found for this episode. Try another source or retry later.",
            Some("NOT_FOUND"),
            None,
        );
    }

    // Wrap stream & subtitle URLs in short-lived signed tickets served by `/api/source/media-proxy`.
    let mut tickets = state.media_tickets.lock().await;
    tickets.retain(|_, t| t.created_at.elapsed() < Duration::from_secs(8 * 3600));
    let mut default_sub_headers: HashMap<String, String> = HashMap::new();
    if let Some(streams) = val.get("streams").and_then(|v| v.as_array()) {
        for s in streams {
            if let Some(h) = s
                .get("headers")
                .and_then(|v| serde_json::from_value::<HashMap<String, String>>(v.clone()).ok())
            {
                if !h.is_empty() {
                    default_sub_headers = h;
                    break;
                }
            }
        }
    }
    for (field, kind) in [
        ("streams", MediaTicketKind::Stream),
        ("subtitles", MediaTicketKind::Subtitle),
    ] {
        if let Some(arr) = val.get_mut(field).and_then(|v| v.as_array_mut()) {
            for item in arr.iter_mut() {
                let Some(raw_url) = item.get("url").and_then(|v| v.as_str()).map(ToString::to_string) else {
                    continue;
                };
                if kind == MediaTicketKind::Stream {
                    // Guarantee `type` ("hls" | "mp4") is always present for EpisodePlayer.
                    if item.get("type").and_then(|v| v.as_str()).is_none() {
                        let is_hls = item.get("isHls").and_then(|v| v.as_bool()).unwrap_or(false)
                            || raw_url.to_ascii_lowercase().contains("m3u8");
                        if let Some(obj) = item.as_object_mut() {
                            obj.insert("type".to_string(), json!(if is_hls { "hls" } else { "mp4" }));
                        }
                    }
                }
                if raw_url.starts_with('/') {
                    continue;
                }
                let mut headers: HashMap<String, String> = item
                    .get("headers")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                if kind == MediaTicketKind::Subtitle && headers.is_empty() {
                    headers = default_sub_headers.clone();
                }
                let audio_tracks: Vec<MediaTicketAudioTrack> = if kind == MediaTicketKind::Stream {
                    item.get("audioTracks")
                        .and_then(|v| v.as_array())
                        .map(|tracks| {
                            tracks
                                .iter()
                                .filter_map(|t| {
                                    let tu = t.get("url").and_then(|v| v.as_str())?.trim();
                                    if tu.is_empty() {
                                        return None;
                                    }
                                    let th = t
                                        .get("headers")
                                        .and_then(|v| {
                                            serde_json::from_value::<HashMap<String, String>>(v.clone()).ok()
                                        })
                                        .filter(|h| !h.is_empty())
                                        .unwrap_or_else(|| headers.clone());
                                    Some(MediaTicketAudioTrack {
                                        url: tu.to_string(),
                                        lang: t
                                            .get("lang")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("Audio")
                                            .to_string(),
                                        headers: th,
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default()
                } else {
                    vec![]
                };
                let token = db::new_id();
                insert_media_ticket(
                    &mut tickets,
                    token.clone(),
                    MediaTicket {
                        url: raw_url,
                        kind,
                        headers,
                        audio_tracks,
                        created_at: Instant::now(),
                    },
                );
                if let Some(obj) = item.as_object_mut() {
                    obj.insert(
                        "url".to_string(),
                        json!(format!("/api/source/media-proxy?t={token}")),
                    );
                    obj.remove("headers");
                    obj.remove("audioTracks");
                    if kind == MediaTicketKind::Subtitle {
                        obj.insert("format".to_string(), json!("vtt"));
                    }
                }
            }
        }
    }
    ok_json(val).into_response()
}

async fn source_filters(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
) -> Response {
    if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
        return match state.engines.anime_source_filters(raw_id).await {
            Ok(v) => ok_json(v).into_response(),
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
        return match state.engines.suwayomi_source_filters(raw_id).await {
            Ok(v) => ok_json(v).into_response(),
            Err(msg) => engine_err_response(&state, &source_id, "browse", &msg).await,
        };
    }
    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    match state.sandbox.call(&spec, "getFilters", vec![]).await {
        Ok(v) => ok_json(v).into_response(),
        Err(err) => source_err_response(err),
    }
}

async fn fetch_manga_updates_impl(
    state: &AppState,
    source_id: &str,
    manga_slug: &str,
    manga_id_hint: Option<&str>,
) -> Value {
    let db_path = state.config.db_path.clone();
    let sid_lookup = source_id.to_string();
    let slug_lookup = manga_slug.to_string();
    let hint_lookup = manga_id_hint.map(ToString::to_string);
    let (resolved_manga_id, manga_title) = tokio::task::spawn_blocking(move || {
        let Ok(conn) = db::open_db(&db_path) else {
            return (hint_lookup, slug_lookup);
        };
        if let Some(ref mid) = hint_lookup {
            if let Ok(title) = conn.query_row::<String, _, _>(
                "SELECT title FROM mangas WHERE id = ?1",
                params![mid],
                |r| r.get(0),
            ) {
                return (Some(mid.clone()), title);
            }
        }
        if let Ok((id, title)) = conn.query_row::<(String, String), _, _>(
            "SELECT id, title FROM mangas WHERE source = ?1 AND slug = ?2 LIMIT 1",
            params![&sid_lookup, &slug_lookup],
            |r| Ok((r.get(0)?, r.get(1)?)),
        ) {
            return (Some(id), title);
        }
        (hint_lookup, slug_lookup)
    })
    .await
    .unwrap_or_else(|_| (manga_id_hint.map(ToString::to_string), manga_slug.to_string()));

    let fetch_res: Result<(Vec<Value>, Option<Value>), (String, String)> =
        if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
            // Fetch chapters directly first (parity with Node fetchMangaUpdates) so a
            // metadata/details hiccup never blocks fetching and storing chapters.
            match state.engines.suwayomi_source_chapters(raw_id, manga_slug).await {
                Ok(chs) => Ok((chs, None)),
                Err(msg) => {
                    let code = if msg.to_ascii_lowercase().contains("cloudflare")
                        || msg.to_ascii_lowercase().contains("challenge")
                        || state
                            .engines
                            .engine_asked_for_clearance_for_source(source_id)
                            .await
                    {
                        "CHALLENGE_REQUIRED"
                    } else if msg.to_ascii_lowercase().contains("timeout") {
                        "TIMEOUT"
                    } else {
                        "UPSTREAM_ERROR"
                    };
                    Err((code.to_string(), msg))
                }
            }
        } else if let Some(raw_id) = source_id.strip_prefix("aniyomi-") {
            match state.engines.anime_source_episodes(raw_id, manga_slug).await {
                Ok(chs) => Ok((chs, None)),
                Err(msg) => {
                    let code = if msg.to_ascii_lowercase().contains("cloudflare")
                        || msg.to_ascii_lowercase().contains("challenge")
                        || state
                            .engines
                            .engine_asked_for_clearance_for_source(source_id)
                            .await
                    {
                        "CHALLENGE_REQUIRED"
                    } else if msg.to_ascii_lowercase().contains("timeout") {
                        "TIMEOUT"
                    } else {
                        "UPSTREAM_ERROR"
                    };
                    Err((code.to_string(), msg))
                }
            }
        } else {
            match state.resolve_source(source_id).await {
                Ok(spec) => match state
                    .sandbox
                    .call(&spec, "fetchMangaUpdates", vec![json!(manga_slug)])
                    .await
                {
                    Ok(v) => Ok((v.as_array().cloned().unwrap_or_default(), None)),
                    Err(err) => Err((
                        err.code.unwrap_or_else(|| "UNCLASSIFIED".to_string()),
                        err.message,
                    )),
                },
                Err(_) => Err((
                    "NOT_FOUND".to_string(),
                    format!("Source \"{source_id}\" is not installed"),
                )),
            }
        };

    match fetch_res {
        Ok((chapters, details_opt)) => {
            let db_path = state.config.db_path.clone();
            let sid = source_id.to_string();
            let slug = manga_slug.to_string();
            let mid = resolved_manga_id.clone();
            let title_for_log = manga_title.clone();
            let sync_out = tokio::task::spawn_blocking(move || -> (usize, Vec<Value>, String) {
                let Ok(conn) = db::open_db(&db_path) else {
                    return (0, vec![], String::new());
                };
                let existing_keys: std::collections::HashSet<String> = conn
                    .prepare(
                        "SELECT source_chapter_key FROM chapters WHERE source = ?1 AND manga_slug = ?2",
                    )
                    .ok()
                    .and_then(|mut s| {
                        s.query_map(params![&sid, &slug], |r| r.get::<_, String>(0))
                            .ok()
                            .map(|rows| rows.filter_map(Result::ok).collect())
                    })
                    .unwrap_or_default();

                let mut added_list = Vec::new();
                for ch in &chapters {
                    let key = ch
                        .get("source_chapter_key")
                        .or_else(|| ch.get("id"))
                        .or_else(|| ch.get("key"))
                        .or_else(|| ch.get("url"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let is_new = !key.is_empty() && !existing_keys.contains(key);
                    if db::upsert_chapter_from_value(&conn, mid.as_deref(), &sid, &slug, ch).is_ok()
                        && is_new
                    {
                        added_list.push(json!({
                            "source_chapter_key": key,
                            "chapter_number": ch.get("chapter_number").or_else(|| ch.get("number")).and_then(|v| v.as_f64()).unwrap_or(0.0),
                            "name": ch.get("name").or_else(|| ch.get("title")).cloned().unwrap_or(Value::Null),
                        }));
                    }
                }

                let mut thumb = String::new();
                if let (Some(ref m_id), Some(ref det)) = (&mid, &details_opt) {
                    let new_thumb = det
                        .get("thumbnail_url")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    let new_author = det
                        .get("author")
                        .and_then(|v| {
                            v.as_str().map(ToString::to_string).or_else(|| {
                                v.as_array().map(|arr| {
                                    arr.iter()
                                        .filter_map(|x| x.as_str())
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                        .collect::<Vec<_>>()
                                        .join(", ")
                                })
                            })
                        })
                        .unwrap_or_default();
                    let new_author = new_author.trim();
                    let new_status = det
                        .get("status")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    let new_desc = det
                        .get("description")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    if !new_thumb.is_empty() {
                        thumb = new_thumb.to_string();
                        let _ = conn.execute(
                            "UPDATE mangas SET thumbnail_url = ?1, updated_at = ?2 WHERE id = ?3",
                            params![new_thumb, db::now_iso(), m_id],
                        );
                    }
                    if !new_author.is_empty() {
                        let _ = conn.execute(
                            "UPDATE mangas SET author = ?1 WHERE id = ?2 AND (author IS NULL OR author = '' OR author = 'Unknown')",
                            params![new_author, m_id],
                        );
                    }
                    if !new_status.is_empty() {
                        let _ = conn.execute(
                            "UPDATE mangas SET status = ?1 WHERE id = ?2",
                            params![new_status, m_id],
                        );
                    }
                    if !new_desc.is_empty() {
                        let _ = conn.execute(
                            "UPDATE mangas SET description = ?1 WHERE id = ?2 AND (description IS NULL OR description = '')",
                            params![new_desc, m_id],
                        );
                    }
                }
                if thumb.is_empty() {
                    if let Some(ref m_id) = mid {
                        thumb = conn
                            .query_row::<String, _, _>(
                                "SELECT COALESCE(thumbnail_url, '') FROM mangas WHERE id = ?1",
                                params![m_id],
                                |r| r.get(0),
                            )
                            .unwrap_or_default();
                    }
                }

                let added = added_list.len();
                if added > 0 {
                    let _ = db::record_update_log(
                        &conn,
                        &sid,
                        mid.as_deref(),
                        "new_chapters",
                        &format!("{title_for_log}: {added} new chapter(s)"),
                        "",
                    );
                    if let Some(ref m_id) = mid {
                        let now = db::now_iso();
                        let _ = conn.execute(
                            "INSERT INTO manga_library (manga_id, is_bookmarked, shelf_status, notification_read, created_at, updated_at)
                             VALUES (?1, 0, NULL, 0, ?2, ?2)
                             ON CONFLICT(manga_id) DO UPDATE SET notification_read = 0, updated_at = ?2",
                            params![m_id, &now],
                        );
                        let _ = conn.execute(
                            "UPDATE user_manga_state SET notification_read = 0, updated_at = ?1, edited_at = ?1 WHERE manga_id = ?2",
                            params![&now, m_id],
                        );
                    }
                }
                (added, added_list, thumb)
            })
            .await
            .unwrap_or((0, vec![], String::new()));

            let (added, added_list, thumb) = sync_out;
            state.source_health.record_outcome(source_id, "update", None);
            if added > 0 {
                state.announce("library");
            }
            json!({
                "newChapters": added,
                "newChapterList": added_list,
                "changedChapters": 0,
                "thumbnail_url": thumb,
                "failed": false,
                "added": added,
                "manga_slug": manga_slug,
            })
        }
        Err((code, msg)) => {
            state
                .source_health
                .record_outcome(source_id, "update", Some(&code));
            let db_path = state.config.db_path.clone();
            let sid = source_id.to_string();
            let mid = resolved_manga_id.clone();
            let title_for_log = manga_title.clone();
            let err_detail = msg.clone();
            let _ = tokio::task::spawn_blocking(move || {
                if let Ok(conn) = db::open_db(&db_path) {
                    let _ = db::record_update_log(
                        &conn,
                        &sid,
                        mid.as_deref(),
                        "error",
                        &format!("{title_for_log}: update failed"),
                        &err_detail,
                    );
                }
            })
            .await;
            json!({
                "newChapters": 0,
                "newChapterList": [],
                "changedChapters": 0,
                "thumbnail_url": "",
                "failed": true,
                "errorCode": code,
                "added": 0,
                "manga_slug": manga_slug,
            })
        }
    }
}

async fn source_manga_updates(
    State(state): State<AppState>,
    AxumPath((source_id, manga_slug)): AxumPath<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let manga_id = body
        .get("manga_id")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    let result = fetch_manga_updates_impl(&state, &source_id, &manga_slug, manga_id.as_deref()).await;
    ok_json(result).into_response()
}

async fn get_library_check_updates(State(state): State<AppState>) -> Json<Value> {
    let guard = state.update_check.lock().await;
    ok_json(json!({ "running": guard.running, "last": guard.last }))
}

async fn start_library_check_updates(State(state): State<AppState>, headers: HeaderMap) -> Json<Value> {
    {
        let mut guard = state.update_check.lock().await;
        if guard.running {
            return ok_json(json!({ "started": false }));
        }
        guard.running = true;
    }
    let uid = current_user_id(&state, &headers);
    let st = state.clone();
    tokio::spawn(async move {
        struct RunningReset(Arc<Mutex<UpdateCheckState>>);
        impl Drop for RunningReset {
            fn drop(&mut self) {
                if let Ok(mut g) = self.0.try_lock() {
                    g.running = false;
                }
            }
        }
        let _reset_guard = RunningReset(Arc::clone(&st.update_check));

        let db_path = st.config.db_path.clone();
        let uid_for_q = uid.clone();
        let titles: Vec<(String, String, String)> = tokio::task::spawn_blocking(move || {
            let Ok(conn) = db::open_db(&db_path) else {
                return vec![];
            };
            if let Some(ref u) = uid_for_q {
                let Ok(mut stmt) = conn.prepare(
                    "SELECT m.id, m.source, m.slug
                     FROM mangas m
                     JOIN user_library ul ON ul.manga_id = m.id
                     WHERE ul.user_id = ?1 AND ul.deleted_at IS NULL",
                ) else {
                    return vec![];
                };
                stmt.query_map(params![u], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                    .ok()
                    .map(|rows| rows.filter_map(Result::ok).collect())
                    .unwrap_or_default()
            } else {
                let Ok(mut stmt) = conn.prepare("SELECT id, source, slug FROM mangas WHERE in_library = 1") else {
                    return vec![];
                };
                stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                    .ok()
                    .map(|rows| rows.filter_map(Result::ok).collect())
                    .unwrap_or_default()
            }
        })
        .await
        .unwrap_or_default();

        let checked = titles.len();
        let mut manga_with_new_chapters = 0usize;
        let mut total_new_chapters = 0usize;
        let mut failed = 0usize;
        for (mid, source_id, slug) in titles {
            let res = fetch_manga_updates_impl(&st, &source_id, &slug, Some(&mid)).await;
            if res.get("failed").and_then(|v| v.as_bool()).unwrap_or(false) {
                failed += 1;
            }
            let added = res.get("newChapters").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            if added > 0 {
                manga_with_new_chapters += 1;
                total_new_chapters += added;
            }
        }
        let mut guard = st.update_check.lock().await;
        guard.running = false;
        guard.last = Some(json!({
            "checked": checked,
            "mangaWithNewChapters": manga_with_new_chapters,
            "totalNewChapters": total_new_chapters,
            "updated": manga_with_new_chapters,
            "failed": failed,
            "alreadyRunning": false,
            "finished_at": db::now_iso(),
        }));
        if manga_with_new_chapters > 0 {
            st.announce("library");
        }
    });
    ok_json(json!({ "started": true }))
}

async fn get_browser_session(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
) -> Json<Value> {
    let sess = state.sandbox.get_browser_session(&source_id).await;
    match sess {
        Some(s) => {
            let cookies: Vec<Value> = s
                .cookies
                .iter()
                .map(|c| {
                    json!({
                        "name": c.name,
                        "domain": c.domain,
                        "path": c.path,
                        "expires": c.expires,
                    })
                })
                .collect();
            ok_json(json!({
                "saved": !cookies.is_empty() || s.user_agent.is_some(),
                "hasSession": !cookies.is_empty(),
                "cookieCount": cookies.len(),
                "cookies": cookies,
                "userAgent": s.user_agent,
                "updatedAt": s.updated_at,
            }))
        }
        None => ok_json(json!({
            "saved": false,
            "hasSession": false,
            "cookieCount": 0,
            "cookies": [],
            "userAgent": Value::Null,
            "updatedAt": Value::Null,
        })),
    }
}

async fn put_browser_session(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let existing = state.sandbox.get_browser_session(&source_id).await;
    let cookies: Vec<StoredCookie> = match body.get("cookies") {
        Some(v) => serde_json::from_value(v.clone()).unwrap_or_default(),
        None => existing.as_ref().map(|s| s.cookies.clone()).unwrap_or_default(),
    };
    let user_agent = body
        .get("userAgent")
        .or_else(|| body.get("user_agent"))
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
        .or_else(|| existing.and_then(|s| s.user_agent));
    let now = db::now_iso();
    let rec = BrowserSessionRecord {
        user_agent: user_agent.clone(),
        cookies: cookies.clone(),
        updated_at: Some(now.clone()),
    };
    state.sandbox.save_browser_session(&source_id, rec).await;
    ok_json(json!({
        "hasSession": !cookies.is_empty(),
        "cookieCount": cookies.len(),
        "userAgent": user_agent,
        "updatedAt": now,
    }))
}

async fn delete_browser_session(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
) -> Json<Value> {
    state.sandbox.clear_browser_session(&source_id).await;
    ok_json(Value::Null)
}

const SOURCE_URL_KEYS_LIMIT: usize = 5_000;
const SOURCE_URL_MAX_LEN: usize = 2_048;
const SOURCE_KEY_MAX_LEN: usize = 512;

fn parse_url_keys_array(body: &Value, field: &str) -> Result<Vec<String>, &'static str> {
    let Some(val) = body.get(field) else {
        return Ok(Vec::new());
    };
    if val.is_null() {
        return Ok(Vec::new());
    }
    let Some(arr) = val.as_array() else {
        return Err("URL key lists must be arrays of strings");
    };
    if arr.len() > SOURCE_URL_KEYS_LIMIT {
        return Err("At most 5000 URLs per request");
    }
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(s) = item.as_str() else {
            return Err("URLs must be non-empty strings");
        };
        if s.is_empty() || s.len() > SOURCE_URL_MAX_LEN {
            return Err("URLs must be between 1 and 2048 characters");
        }
        out.push(s.to_string());
    }
    Ok(out)
}

fn encode_proma_url_key(url: &str) -> Value {
    let encoded = base64::Engine::encode(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        url.as_bytes(),
    );
    if !encoded.is_empty() && encoded.len() <= SOURCE_KEY_MAX_LEN {
        Value::String(encoded)
    } else {
        Value::Null
    }
}

async fn source_keys_from_urls(
    State(state): State<AppState>,
    AxumPath(source_id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    if source_id.starts_with("suwayomi-") || source_id.starts_with("aniyomi-") {
        let manga = match parse_url_keys_array(&body, "manga") {
            Ok(v) => v,
            Err(msg) => return err_json(StatusCode::BAD_REQUEST, msg, Some("VALIDATION_ERROR"), None),
        };
        let chapters = match parse_url_keys_array(&body, "chapters") {
            Ok(v) => v,
            Err(msg) => return err_json(StatusCode::BAD_REQUEST, msg, Some("VALIDATION_ERROR"), None),
        };
        if manga.len() + chapters.len() > SOURCE_URL_KEYS_LIMIT {
            return err_json(
                StatusCode::BAD_REQUEST,
                "At most 5000 URLs per request",
                Some("VALIDATION_ERROR"),
                None,
            );
        }
        // ProMa-Engines identifies titles and chapters/episodes directly by base64url(url),
        // matching the exact SManga.url / SChapter.url stored in Tachiyomi/Mihon/Komikku backups.
        // Legacy Suwayomi GraphQL uses server-local integer IDs: resolve any titles already in
        // Suwayomi's DB by URL, and leave unknown ones null so the importer resolves them via
        // live title search against that source instead of guessing broken string slugs.
        let proma_supported = source_id.starts_with("aniyomi-") || state.engines.use_proma_for_manga();
        if !proma_supported {
            if let Some(raw_id) = source_id.strip_prefix("suwayomi-") {
                if let Some(resolved_manga) = state
                    .engines
                    .suwayomi_lookup_manga_ids_by_url(raw_id, &manga)
                    .await
                {
                    return ok_json(json!({
                        "supported": true,
                        "manga": resolved_manga,
                        "chapters": vec![Value::Null; chapters.len()],
                    }))
                    .into_response();
                }
            }
            return ok_json(json!({
                "supported": false,
                "manga": vec![Value::Null; manga.len()],
                "chapters": vec![Value::Null; chapters.len()],
            }))
            .into_response();
        }
        return ok_json(json!({
            "supported": true,
            "manga": manga.iter().map(|u| encode_proma_url_key(u)).collect::<Vec<_>>(),
            "chapters": chapters.iter().map(|u| encode_proma_url_key(u)).collect::<Vec<_>>(),
        }))
        .into_response();
    }

    let spec = match state.resolve_source(&source_id).await {
        Ok(s) => s,
        Err(r) => return r,
    };
    match state.sandbox.call(&spec, "keysFromUrls", vec![body]).await {
        Ok(v) => ok_json(v).into_response(),
        Err(err) => source_err_response(err),
    }
}


async fn get_source_network(State(state): State<AppState>) -> Json<Value> {
    let path = state.config.data_dir.join("source-network.json");
    let val: Value = std::fs::read_to_string(path)
        .ok()
        .and_then(|r| serde_json::from_str(&r).ok())
        .unwrap_or_else(|| json!({ "userAgent": null, "dohUrl": null }));
    ok_json(val)
}

async fn patch_source_network(State(state): State<AppState>, Json(body): Json<Value>) -> Json<Value> {
    let path = state.config.data_dir.join("source-network.json");
    let mut current: Value = std::fs::read_to_string(&path)
        .ok()
        .and_then(|r| serde_json::from_str(&r).ok())
        .unwrap_or_else(|| json!({ "userAgent": null, "dohUrl": null }));
    if let (Some(dst), Some(src)) = (current.as_object_mut(), body.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    let _ = std::fs::create_dir_all(&state.config.data_dir);
    if let Ok(raw) = serde_json::to_string_pretty(&current) {
        let _ = std::fs::write(&path, raw);
    }
    state
        .sandbox
        .set_network_user_agent(
            current
                .get("userAgent")
                .and_then(|v| v.as_str())
                .map(ToString::to_string),
        )
        .await;
    ok_json(current)
}


async fn get_source_health(State(state): State<AppState>) -> Json<Value> {
    ok_json(Value::Array(state.source_health.snapshot()))
}


pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/source/sources", get(get_sources))
        .route("/api/source/list", get(get_sources))
        .route("/api/source/health", get(get_source_health))
        .route("/api/source/capabilities", get(get_all_capabilities))
        .route(
            "/api/source/library/check-updates",
            get(get_library_check_updates).post(start_library_check_updates),
        )
        .route("/api/source/{source_id}/capabilities", get(get_source_capabilities))
        .route("/api/source/{source_id}/catalogue", get(source_catalogue_page))
        .route("/api/source/{source_id}/search-page", get(source_search_page))
        .route("/api/source/{source_id}/manga", get(source_manga_legacy))
        .route("/api/source/{source_id}/search", get(source_search_legacy))
        .route("/api/source/{source_id}/manga/{manga_id}", get(source_manga_details))
        .route("/api/source/{source_id}/manga/{manga_id}/thumbnail", get(source_manga_thumbnail))
        .route("/api/source/{source_id}/manga/{manga_slug}/updates", post(source_manga_updates))
        .route("/api/source/{source_id}/chapter/{chapter_id}/pages", get(source_chapter_pages))
        .route("/api/source/{source_id}/episode/{episode_id}/streams", get(source_episode_streams))
        .route("/api/source/{source_id}/filters", get(source_filters))
        .route(
            "/api/source/{source_id}/browser-session",
            get(get_browser_session)
                .put(put_browser_session)
                .delete(delete_browser_session),
        )
        .route("/api/source/{source_id}/keys-from-urls", post(source_keys_from_urls))
        .route("/api/source-network", get(get_source_network).patch(patch_source_network))
}
