use super::*;
use super::sources_anime::{decode_proma_url_key, format_proma_manga_chapters};

fn format_suwayomi_upload_date(val: Option<&Value>) -> String {
    let ms = match val {
        Some(Value::Number(n)) => n.as_i64(),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if let Ok(n) = trimmed.parse::<i64>() {
                Some(n)
            } else if !trimmed.is_empty() && chrono::DateTime::parse_from_rfc3339(trimmed).is_ok() {
                return trimmed.to_string();
            } else {
                None
            }
        }
        _ => None,
    };
    match ms {
        Some(n) if n > 0 => {
            let millis = if n < 10_000_000_000 { n * 1000 } else { n };
            chrono::DateTime::from_timestamp_millis(millis)
                .map(|d| d.to_rfc3339())
                .unwrap_or_default()
        }
        _ => String::new(),
    }
}

impl EngineManager {
    // â”€â”€â”€ Live Manga APK (`suwayomi-*`) Sources (ProMa-Engines Unified or External Suwayomi) â”€â”€

    /// Returns `(base_url, bearer_token)` when ProMa-Engines handles built-in manga APKs,
    /// auto-starting ProMa-Engines on demand if installed and currently in standby.
    async fn proma_manga_connection(&self) -> Option<(String, String)> {
        if !self.use_proma_for_manga() {
            return None;
        }
        self.ensure_anime_engine_connection().await.ok()
    }

    pub async fn list_suwayomi_sources(&self) -> Vec<Value> {
        // Fast path: unified ProMa-Engines Rust host (reads live or SQLite engine.db at 0 MB Java!).
        if self.use_proma_for_manga() {
            if let Some((base, token)) = self.anime_engine_connection().await {
                if let Ok(resp) = self
                    .http
                    .get(format!("{base}/manga/sources"))
                    .bearer_auth(&token)
                    .send()
                    .await
                {
                    if resp.status().is_success() {
                        let arr: Vec<Value> = resp.json().await.unwrap_or_default();
                        return arr
                            .into_iter()
                            .filter_map(|s| {
                                let raw_id = s.get("id").and_then(|v| v.as_str())?;
                                Some(json!({
                                    "id": format!("suwayomi-{raw_id}"),
                                    "name": s.get("name").and_then(|v| v.as_str()).unwrap_or(raw_id),
                                    "lang": s.get("lang").and_then(|v| v.as_str()).unwrap_or("en"),
                                    "base_url": s.get("baseUrl").and_then(|v| v.as_str()).unwrap_or(""),
                                    "isNSFW": s.get("nsfw").and_then(|v| v.as_bool()).unwrap_or(false),
                                    "provider": "suwayomi",
                                    "kind": "manga",
                                    "pkg": s.get("pkg").and_then(|v| v.as_str()).unwrap_or(""),
                                    "supportsLatest": s.get("supportsLatest").and_then(|v| v.as_bool()).unwrap_or(true),
                                }))
                            })
                            .collect();
                    }
                }
            }
            // Standby / stopped fallback: read installed manga sources straight from SQLite engine.db!
            let disk_exts = read_disk_proma_extensions(&self.anime_dir(), "manga");
            let mut out = Vec::new();
            for ext in disk_exts {
                let ext_nsfw = ext.get("nsfw").and_then(|v| v.as_bool()).unwrap_or(false);
                let ext_pkg = ext.get("pkg").and_then(|v| v.as_str()).unwrap_or("");
                if let Some(srcs) = ext.get("sources").and_then(|v| v.as_array()) {
                    for s in srcs {
                        let Some(raw_id) = s.get("id").and_then(|v| v.as_str()) else {
                            continue;
                        };
                        out.push(json!({
                            "id": format!("suwayomi-{raw_id}"),
                            "name": s.get("name").and_then(|v| v.as_str()).unwrap_or(raw_id),
                            "lang": s.get("lang").and_then(|v| v.as_str()).unwrap_or("en"),
                            "base_url": s.get("baseUrl").and_then(|v| v.as_str()).unwrap_or(""),
                            "isNSFW": s.get("nsfw").and_then(|v| v.as_bool()).unwrap_or(ext_nsfw),
                            "provider": "suwayomi",
                            "kind": "manga",
                            "pkg": ext_pkg,
                            "supportsLatest": s.get("supportsLatest").and_then(|v| v.as_bool()).unwrap_or(true),
                        }));
                    }
                }
            }
            return out;
        }

        let settings = self.load_suwayomi_settings();
        if settings.mode == "off" {
            return vec![];
        }
        let built_in_mode = matches!(settings.mode.as_str(), "built-in" | "engine");
        let Some((base, user, pass)) = self.active_suwayomi_endpoint() else {
            return if built_in_mode {
                read_cached_suwayomi_sources(&self.suwayomi_dir())
            } else {
                vec![]
            };
        };
        let mut req = self.http.post(format!("{base}/api/graphql")).json(&json!({
            "query": "query { sources { nodes { id name lang iconUrl isNsfw supportsLatest baseUrl } } }"
        }));
        if let (Some(u), Some(p)) = (user, pass) {
            req = req.basic_auth(u, Some(p));
        }
        let Ok(resp) = req.send().await else {
            return if built_in_mode {
                read_cached_suwayomi_sources(&self.suwayomi_dir())
            } else {
                vec![]
            };
        };
        let Ok(data) = resp.json::<Value>().await else {
            return if built_in_mode {
                read_cached_suwayomi_sources(&self.suwayomi_dir())
            } else {
                vec![]
            };
        };
        let Some(raw_nodes) = data
            .pointer("/data/sources/nodes")
            .and_then(|v| v.as_array())
            .cloned()
        else {
            return if built_in_mode {
                read_cached_suwayomi_sources(&self.suwayomi_dir())
            } else {
                vec![]
            };
        };
        if built_in_mode {
            // Persist Node-compatible standby cache so Discover sources never vanish when Suwayomi sleeps on idle.
            let cache_entries: Vec<Value> = raw_nodes
                .iter()
                .filter(|s| s.get("id").and_then(|v| v.as_str()).is_some_and(|id| id != "0"))
                .cloned()
                .collect();
            write_standby_json(
                &self.suwayomi_dir().join("cached-sources.json"),
                &Value::Array(cache_entries),
            );
        }
        raw_nodes
            .iter()
            .filter_map(|s| {
                let raw_id = s.get("id").and_then(|v| v.as_str())?;
                if raw_id == "0" {
                    return None; // skip Suwayomi internal local source
                }
                let icon_url = s
                    .get("iconUrl")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|u| !u.is_empty())
                    .map(|raw| {
                        if raw.starts_with('/') {
                            format!("{base}{raw}")
                        } else {
                            extensions::normalize_repo_url(raw)
                        }
                    });
                Some(json!({
                    "id": format!("suwayomi-{raw_id}"),
                    "name": s.get("name").and_then(|v| v.as_str()).unwrap_or(raw_id),
                    "lang": s.get("lang").and_then(|v| v.as_str()).unwrap_or("en"),
                    "base_url": s.get("baseUrl").and_then(|v| v.as_str()).unwrap_or(""),
                    "icon_url": icon_url,
                    "isNSFW": s.get("isNsfw").and_then(|v| v.as_bool()).unwrap_or(false),
                    "provider": "suwayomi",
                    "kind": "manga",
                    "supportsLatest": s.get("supportsLatest").and_then(|v| v.as_bool()).unwrap_or(true),
                }))
            })
            .collect()
    }

    async fn fetch_proma_manga_raw_filters(
        &self,
        base: &str,
        token: &str,
        raw_id: &str,
    ) -> Result<Vec<engine_filters::RawFilter>, String> {
        let cache_key = format!("proma-manga:{raw_id}");
        if let Some(cached) = self.cached_raw_filters(&cache_key) {
            return Ok(cached);
        }
        let url = format!("{base}/manga/sources/{}/filters", urlencoding_seg(raw_id));
        let resp = self
            .http
            .get(&url)
            .bearer_auth(token)
            .timeout(self.solver.request_timeout(30))
            .send()
            .await
            .map_err(|e| format!("ProMa-Engines manga filters request failed: {e}"))?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            self.store_raw_filters(cache_key, Vec::new());
            return Ok(Vec::new());
        }
        if !resp.status().is_success() {
            return Err(format!(
                "ProMa-Engines manga filters answered HTTP {}",
                resp.status().as_u16()
            ));
        }
        let raw_json: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
        let parsed = engine_filters::parse_raw_filters(&raw_json);
        self.store_raw_filters(cache_key, parsed.clone());
        Ok(parsed)
    }

    async fn fetch_suwayomi_graphql_raw_filters(
        &self,
        base: &str,
        user: Option<&str>,
        pass: Option<&str>,
        raw_id: &str,
    ) -> Result<Vec<engine_filters::RawFilter>, String> {
        let cache_key = format!("suwayomi:{raw_id}");
        if let Some(cached) = self.cached_raw_filters(&cache_key) {
            return Ok(cached);
        }
        let mut req = self
            .http
            .post(format!("{base}/api/graphql"))
            .timeout(Duration::from_secs(30))
            .json(&json!({
                "query": engine_filters::SUWAYOMI_FILTERS_QUERY,
                "variables": { "id": raw_id },
            }));
        if let (Some(u), Some(p)) = (user, pass) {
            req = req.basic_auth(u, Some(p));
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("Suwayomi filters request failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!(
                "Suwayomi filters answered HTTP {}",
                resp.status().as_u16()
            ));
        }
        let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
        if let Some(err) = extract_suwayomi_graphql_error(&data) {
            return Err(err);
        }
        if data.pointer("/data/source").is_none_or(|v| v.is_null()) {
            return Err("Suwayomi no longer has this source".to_string());
        }
        let raw_val = data
            .pointer("/data/source/filters")
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new()));
        let parsed = engine_filters::parse_raw_filters(&raw_val);
        self.store_raw_filters(cache_key, parsed.clone());
        Ok(parsed)
    }

    pub async fn suwayomi_source_filters(&self, raw_id: &str) -> Result<Value, String> {
        if self.use_proma_for_manga() {
            let _activity = self.begin_activity(ManagedEngine::Anime).await;
            if let Some((base, token)) = self.proma_manga_connection().await {
                let raw = self.fetch_proma_manga_raw_filters(&base, &token, raw_id).await?;
                return Ok(Value::Array(engine_filters::to_manga_filters(&raw)));
            }
        }
        let _activity = self.begin_activity(ManagedEngine::Suwayomi).await;
        let (base, user, pass) = self.ensure_suwayomi_endpoint().await?;
        let raw = self
            .fetch_suwayomi_graphql_raw_filters(&base, user.as_deref(), pass.as_deref(), raw_id)
            .await?;
        Ok(Value::Array(engine_filters::to_manga_filters(&raw)))
    }

    pub async fn suwayomi_source_browse(
        &self,
        raw_id: &str,
        mode: &str, // "POPULAR" | "LATEST" | "SEARCH"
        query: Option<&str>,
        cursor: Option<&str>,
        filters: Option<&Value>,
    ) -> Result<Value, String> {
        let page: u32 = cursor.and_then(|c| c.parse().ok()).filter(|&n| n >= 1).unwrap_or(1);
        let has_filters = engine_filters::has_active_filters(filters);

        // Unified ProMa-Engines Rust host path (replaces Suwayomi-Server JVM!).
        if self.use_proma_for_manga() {
            let _activity = self.begin_activity(ManagedEngine::Anime).await;
            let (base, token) = self.ensure_anime_engine_connection().await?;
            let changes = if has_filters {
                let raw = self.fetch_proma_manga_raw_filters(&base, &token, raw_id).await?;
                engine_filters::to_filter_changes(&raw, filters.unwrap_or(&Value::Null))
            } else {
                Vec::new()
            };

            let send_proma = |base: &str, token: &str| {
                let req = if !changes.is_empty() {
                    let url = format!(
                        "{base}/manga/sources/{}/search?page={page}",
                        urlencoding_seg(raw_id)
                    );
                    self.http
                        .post(&url)
                        .bearer_auth(token)
                        .timeout(self.solver.request_timeout(60))
                        .json(&json!({
                            "query": query.unwrap_or("").trim(),
                            "filters": changes,
                        }))
                } else {
                    let url = match mode {
                        "SEARCH" => format!(
                            "{base}/manga/sources/{}/search?q={}&page={page}",
                            urlencoding_seg(raw_id),
                            urlencoding_seg(query.unwrap_or(""))
                        ),
                        "LATEST" => format!(
                            "{base}/manga/sources/{}/latest?page={page}",
                            urlencoding_seg(raw_id)
                        ),
                        _ => format!(
                            "{base}/manga/sources/{}/popular?page={page}",
                            urlencoding_seg(raw_id)
                        ),
                    };
                    self.http
                        .get(&url)
                        .bearer_auth(token)
                        .timeout(self.solver.request_timeout(60))
                };
                req.send()
            };
            let resp = match send_proma(&base, &token).await {
                Ok(r) => r,
                Err(_) => {
                    let (base2, token2) = self.ensure_anime_engine_connection().await?;
                    send_proma(&base2, &token2)
                        .await
                        .map_err(|e| format!("ProMa-Engines manga browse failed: {e}"))?
                }
            };
            if !resp.status().is_success() {
                return Err(format!("ProMa-Engines answered HTTP {}", resp.status().as_u16()));
            }
            let dto: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let full_id = format!("suwayomi-{raw_id}");
            let items: Vec<Value> = dto
                .get("mangas")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .take(200)
                        .filter_map(|m| {
                            let raw_url = m.get("url").and_then(|v| v.as_str())?;
                            let key = base64::engine::general_purpose::URL_SAFE_NO_PAD
                                .encode(raw_url.as_bytes());
                            Some(json!({
                                "id": key,
                                "slug": key,
                                "title": m.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled"),
                                "source": &full_id,
                                "thumbnail_url": m.get("thumbnailUrl").and_then(|v| v.as_str()).unwrap_or(""),
                            }))
                        })
                        .collect()
                })
                .unwrap_or_default();
            let has_next = dto.get("hasNextPage").and_then(|v| v.as_bool()).unwrap_or(false)
                && !items.is_empty();
            let mut out = json!({ "items": items, "hasMore": has_next });
            if has_next {
                out.as_object_mut()
                    .unwrap()
                    .insert("nextCursor".to_string(), json!((page + 1).to_string()));
            }
            return Ok(out);
        }

        let _activity = self.begin_activity(ManagedEngine::Suwayomi).await;
        let (base, user, pass) = self.ensure_suwayomi_endpoint().await?;
        let changes = if has_filters {
            let raw = self
                .fetch_suwayomi_graphql_raw_filters(&base, user.as_deref(), pass.as_deref(), raw_id)
                .await?;
            engine_filters::to_filter_changes(&raw, filters.unwrap_or(&Value::Null))
        } else {
            Vec::new()
        };
        // Suwayomi's sources apply filters to SEARCH only, so a filtered browse is a blank search.
        let effective_mode = if !changes.is_empty() || mode == "SEARCH" {
            "SEARCH"
        } else {
            mode
        };
        let mut input = json!({
            "source": raw_id,
            "type": effective_mode,
            "page": page,
        });
        if effective_mode == "SEARCH" {
            input.as_object_mut().unwrap().insert("query".to_string(), json!(query.unwrap_or("")));
        }
        if !changes.is_empty() {
            input.as_object_mut().unwrap().insert("filters".to_string(), json!(changes));
        }
        let body = json!({
            "query": "mutation ($input: FetchSourceMangaInput!) { fetchSourceManga(input: $input) { hasNextPage mangas { id title thumbnailUrl } } }",
            "variables": { "input": input }
        });
        let send_gql = |base: &str, user: Option<&str>, pass: Option<&str>| {
            let mut req = self
                .http
                .post(format!("{base}/api/graphql"))
                .timeout(Duration::from_secs(60))
                .json(&body);
            if let (Some(u), Some(p)) = (user, pass) {
                req = req.basic_auth(u, Some(p));
            }
            req.send()
        };
        let (active_base, resp) = match send_gql(&base, user.as_deref(), pass.as_deref()).await {
            Ok(r) => (base, r),
            Err(_) => {
                let (base2, user2, pass2) = self.ensure_suwayomi_endpoint().await?;
                let r = send_gql(&base2, user2.as_deref(), pass2.as_deref())
                    .await
                    .map_err(|e| format!("Suwayomi browse failed: {e}"))?;
                (base2, r)
            }
        };
        let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
        if let Some(err) = extract_suwayomi_graphql_error(&data) {
            return Err(err);
        }
        let full_id = format!("suwayomi-{raw_id}");
        let items: Vec<Value> = data
            .pointer("/data/fetchSourceManga/mangas")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| {
                        let mid = m.get("id").and_then(|v| v.as_i64())?;
                        let thumb = m.get("thumbnailUrl").and_then(|v| v.as_str()).unwrap_or("");
                        let abs_thumb = if thumb.starts_with('/') {
                            format!("{active_base}{thumb}")
                        } else {
                            thumb.to_string()
                        };
                        Some(json!({
                            "id": mid.to_string(),
                            "slug": mid.to_string(),
                            "title": m.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled"),
                            "source": &full_id,
                            "thumbnail_url": abs_thumb,
                        }))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let has_next = data
            .pointer("/data/fetchSourceManga/hasNextPage")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            && !items.is_empty();
        let mut out = json!({ "items": items, "hasMore": has_next });
        if has_next {
            out.as_object_mut()
                .unwrap()
                .insert("nextCursor".to_string(), json!((page + 1).to_string()));
        }
        Ok(out)
    }

    pub async fn suwayomi_lookup_manga_ids_by_url(
        &self,
        raw_id: &str,
        urls: &[String],
    ) -> Option<Vec<Option<String>>> {
        if urls.is_empty() {
            return Some(Vec::new());
        }
        let (base, user, pass) = self.active_suwayomi_endpoint()?;
        let _activity = self.begin_activity(ManagedEngine::Suwayomi).await;
        let mut req = self
            .http
            .post(format!("{base}/api/graphql"))
            .timeout(Duration::from_secs(10))
            .json(&json!({
                "query": "query ($sourceId: LongString!) { mangas(condition: { sourceId: $sourceId }) { nodes { id url } } }",
                "variables": { "sourceId": raw_id }
            }));
        if let (Some(ref u), Some(ref p)) = (&user, &pass) {
            req = req.basic_auth(u, Some(p));
        }
        let resp = req.send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let data: Value = resp.json().await.ok()?;
        if extract_suwayomi_graphql_error(&data).is_some() {
            return None;
        }
        let nodes = data.pointer("/data/mangas/nodes").and_then(|v| v.as_array())?;
        let mut by_url = std::collections::HashMap::<String, String>::with_capacity(nodes.len() * 2);
        let normalize = |u: &str| u.trim().trim_end_matches('/').to_string();
        for node in nodes {
            let Some(id) = node.get("id").and_then(|v| v.as_i64()) else {
                continue;
            };
            let Some(url) = node.get("url").and_then(|v| v.as_str()) else {
                continue;
            };
            let id_str = id.to_string();
            by_url.entry(url.to_string()).or_insert_with(|| id_str.clone());
            by_url.entry(normalize(url)).or_insert(id_str);
        }
        let mapped: Vec<Option<String>> = urls
            .iter()
            .map(|u| by_url.get(u).or_else(|| by_url.get(&normalize(u))).cloned())
            .collect();
        if mapped.iter().any(Option::is_some) {
            Some(mapped)
        } else {
            None
        }
    }

    /// Posts a GraphQL request to Suwayomi, waking the engine if stopped and retrying once
    /// if the engine restarted or dropped the connection mid-flight.
    async fn post_suwayomi_graphql(
        &self,
        body: &Value,
        timeout: Duration,
        op: &str,
    ) -> Result<(String, Value), String> {
        let (base, user, pass) = self.ensure_suwayomi_endpoint().await?;
        let send = |target: &str, u: Option<&str>, p: Option<&str>| {
            let mut req = self
                .http
                .post(format!("{target}/api/graphql"))
                .timeout(timeout)
                .json(body);
            if let (Some(user), Some(pass)) = (u, p) {
                req = req.basic_auth(user, Some(pass));
            }
            req.send()
        };
        let (active_base, resp) = match send(&base, user.as_deref(), pass.as_deref()).await {
            Ok(r) => (base, r),
            Err(_) => {
                let (base2, user2, pass2) = self.ensure_suwayomi_endpoint().await?;
                let r = send(&base2, user2.as_deref(), pass2.as_deref())
                    .await
                    .map_err(|e| format!("{op} failed: {e}"))?;
                (base2, r)
            }
        };
        let data: Value = resp
            .json()
            .await
            .map_err(|e| format!("{op} returned invalid JSON: {e}"))?;
        if let Some(err) = extract_suwayomi_graphql_error(&data) {
            return Err(err);
        }
        Ok((active_base, data))
    }

    pub async fn suwayomi_source_chapters(&self, raw_id: &str, manga_id: &str) -> Result<Vec<Value>, String> {
        if self.use_proma_for_manga() {
            let decoded = decode_proma_url_key(manga_id);
            let src_seg = urlencoding_seg(raw_id);
            let raw = self
                .post_proma_json(
                    &format!("/manga/sources/{src_seg}/chapters"),
                    &json!({ "url": decoded }),
                    "ProMa-Engines manga chapters",
                )
                .await?;
            let ch_list = raw
                .as_array()
                .cloned()
                .ok_or_else(|| "ProMa-Engines manga chapters returned a non-array response".to_string())?;
            return Ok(format_proma_manga_chapters(ch_list));
        }

        let _activity = self.begin_activity(ManagedEngine::Suwayomi).await;
        let mid: i64 = manga_id.parse().map_err(|_| "Invalid Suwayomi manga id")?;
        let (_, d2) = self
            .post_suwayomi_graphql(
                &json!({
                    "query": "mutation ($input: FetchChaptersInput!) { fetchChapters(input: $input) { chapters { id name url realUrl chapterNumber scanlator uploadDate } } }",
                    "variables": { "input": { "mangaId": mid } }
                }),
                Duration::from_secs(60),
                "Suwayomi fetchChapters",
            )
            .await?;
        let chapters: Vec<Value> = d2
            .pointer("/data/fetchChapters/chapters")
            .and_then(|v| v.as_array())
            .ok_or_else(|| "Suwayomi fetchChapters returned no chapter list".to_string())?
            .iter()
            .filter_map(|c| {
                let cid = c.get("id").and_then(|v| v.as_i64())?;
                Some(json!({
                    "id": cid.to_string(),
                    "name": c.get("name").and_then(|v| v.as_str()).unwrap_or("Chapter"),
                    "url": c.get("realUrl").or_else(|| c.get("url")).and_then(|v| v.as_str()).unwrap_or(""),
                    "chapter_number": c.get("chapterNumber").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    "scanlator": c.get("scanlator"),
                    "last_page_read": 0,
                    "release_date": format_suwayomi_upload_date(c.get("uploadDate")),
                    "pages": [],
                }))
            })
            .collect();
        Ok(chapters)
    }

    pub async fn suwayomi_source_details(&self, raw_id: &str, manga_id: &str) -> Result<Value, String> {
        // Unified ProMa-Engines Rust host path when manga_id is a base64url URL key.
        if self.use_proma_for_manga() {
            let decoded = decode_proma_url_key(manga_id);
            let src_seg = urlencoding_seg(raw_id);
            let m = self
                .post_proma_json(
                    &format!("/manga/sources/{src_seg}/details"),
                    &json!({ "url": decoded }),
                    "ProMa-Engines manga details",
                )
                .await?;
            let ch_raw = self
                .post_proma_json(
                    &format!("/manga/sources/{src_seg}/chapters"),
                    &json!({ "url": decoded }),
                    "ProMa-Engines manga chapters",
                )
                .await?;
            let ch_list = ch_raw
                .as_array()
                .cloned()
                .ok_or_else(|| "ProMa-Engines manga chapters returned a non-array response".to_string())?;
            let chapters = format_proma_manga_chapters(ch_list);
            let genres: Vec<String> = m
                .get("genre")
                .and_then(|v| v.as_str())
                .map(|g| g.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect())
                .unwrap_or_default();
            let status = match m.get("status").and_then(|v| v.as_i64()).unwrap_or(0) {
                1 => "ONGOING",
                2 | 4 => "COMPLETED",
                5 => "CANCELLED",
                6 => "HIATUS",
                _ => "UNKNOWN",
            };
            return Ok(json!({
                "id": manga_id,
                "slug": manga_id,
                "title": m.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled"),
                "source": format!("suwayomi-{raw_id}"),
                "thumbnail_url": m.get("thumbnailUrl").and_then(|v| v.as_str()).unwrap_or(""),
                "url": m.get("url").and_then(|v| v.as_str()).unwrap_or(&decoded),
                "author": m.get("author").and_then(|v| v.as_str()).map(|s| vec![s]).unwrap_or_default(),
                "artist": m.get("artist").and_then(|v| v.as_str()).map(|s| vec![s]).unwrap_or_default(),
                "description": m.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                "genres": genres,
                "status": status,
                "chapters": chapters,
            }));
        }

        let _activity = self.begin_activity(ManagedEngine::Suwayomi).await;
        let mid: i64 = manga_id.parse().map_err(|_| "Invalid Suwayomi manga id")?;

        let (base, d1) = self
            .post_suwayomi_graphql(
                &json!({
                    "query": "mutation ($input: FetchMangaInput!) { fetchManga(input: $input) { manga { id title thumbnailUrl url realUrl author artist description genre status } } }",
                    "variables": { "input": { "id": mid } }
                }),
                Duration::from_secs(60),
                "Suwayomi fetchManga",
            )
            .await?;
        let m = d1.pointer("/data/fetchManga/manga").ok_or("Suwayomi manga not found")?;

        let (_, d2) = self
            .post_suwayomi_graphql(
                &json!({
                    "query": "mutation ($input: FetchChaptersInput!) { fetchChapters(input: $input) { chapters { id name url realUrl chapterNumber scanlator uploadDate } } }",
                    "variables": { "input": { "mangaId": mid } }
                }),
                Duration::from_secs(60),
                "Suwayomi fetchChapters",
            )
            .await?;
        let chapters: Vec<Value> = d2
            .pointer("/data/fetchChapters/chapters")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|c| {
                        let cid = c.get("id").and_then(|v| v.as_i64())?;
                        Some(json!({
                            "id": cid.to_string(),
                            "name": c.get("name").and_then(|v| v.as_str()).unwrap_or("Chapter"),
                            "url": c.get("realUrl").or_else(|| c.get("url")).and_then(|v| v.as_str()).unwrap_or(""),
                            "chapter_number": c.get("chapterNumber").and_then(|v| v.as_f64()).unwrap_or(0.0),
                            "scanlator": c.get("scanlator"),
                            "last_page_read": 0,
                            "release_date": format_suwayomi_upload_date(c.get("uploadDate")),
                            "pages": [],
                        }))
                    })
                    .collect()
            })
            .unwrap_or_default();

        let thumb = m.get("thumbnailUrl").and_then(|v| v.as_str()).unwrap_or("");
        let abs_thumb = if thumb.starts_with('/') {
            format!("{base}{thumb}")
        } else {
            thumb.to_string()
        };
        Ok(json!({
            "id": manga_id,
            "slug": manga_id,
            "title": m.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled"),
            "source": format!("suwayomi-{raw_id}"),
            "thumbnail_url": abs_thumb,
            "url": m.get("realUrl").or_else(|| m.get("url")).and_then(|v| v.as_str()).unwrap_or(""),
            "author": m.get("author").and_then(|v| v.as_str()).map(|s| vec![s]).unwrap_or_default(),
            "artist": m.get("artist").and_then(|v| v.as_str()).map(|s| vec![s]).unwrap_or_default(),
            "description": m.get("description").and_then(|v| v.as_str()).unwrap_or(""),
            "genres": m.get("genre").cloned().unwrap_or_else(|| json!([])),
            "status": m.get("status").and_then(|v| v.as_str()).unwrap_or("UNKNOWN"),
            "chapters": chapters,
        }))
    }

    pub async fn suwayomi_source_pages(&self, raw_id: &str, chapter_id: &str) -> Result<Value, String> {
        if self.use_proma_for_manga() {
            let _activity = self.begin_activity(ManagedEngine::Anime).await;
            let (base, token) = self.ensure_anime_engine_connection().await?;
            let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(chapter_id.as_bytes())
                .ok()
                .and_then(|b| String::from_utf8(b).ok())
                .unwrap_or_else(|| chapter_id.to_string());
            let resp = self
                .http
                .post(format!("{base}/manga/sources/{}/pages", urlencoding_seg(raw_id)))
                .bearer_auth(&token)
                .timeout(self.solver.request_timeout(60))
                .json(&json!({ "url": decoded }))
                .send()
                .await
                .map_err(|e| format!("ProMa-Engines pages failed: {e}"))?;
            let pages: Vec<Value> = resp.json().await.unwrap_or_default();
            let items: Vec<Value> = pages
                .into_iter()
                .enumerate()
                .filter_map(|(idx, p)| {
                    let img = p.get("imageUrl").and_then(|v| v.as_str())?;
                    Some(json!({ "index": idx, "image_url": img }))
                })
                .collect();
            let total = items.len();
            return Ok(json!({ "items": items, "total": total }));
        }

        let _activity = self.begin_activity(ManagedEngine::Suwayomi).await;
        let cid: i64 = chapter_id.parse().map_err(|_| "Invalid Suwayomi chapter id")?;
        let (base, data) = self
            .post_suwayomi_graphql(
                &json!({
                    "query": "mutation ($input: FetchChapterPagesInput!) { fetchChapterPages(input: $input) { pages } }",
                    "variables": { "input": { "chapterId": cid } }
                }),
                Duration::from_secs(60),
                "Suwayomi pages",
            )
            .await?;
        let items: Vec<Value> = data
            .pointer("/data/fetchChapterPages/pages")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .enumerate()
                    .filter_map(|(idx, p)| {
                        let raw = p.as_str()?;
                        let abs = if raw.starts_with('/') {
                            format!("{base}{raw}")
                        } else {
                            raw.to_string()
                        };
                        Some(json!({ "index": idx, "image_url": abs }))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let total = items.len();
        Ok(json!({ "items": items, "total": total }))
    }
}

#[cfg(test)]
mod tests {
    use super::format_suwayomi_upload_date;
    use serde_json::json;

    #[test]
    fn suwayomi_upload_date_parses_epoch_and_rejects_empty() {
        assert_eq!(
            format_suwayomi_upload_date(Some(&json!(1_700_000_000_000_i64))),
            "2023-11-14T22:13:20+00:00"
        );
        assert_eq!(
            format_suwayomi_upload_date(Some(&json!("1700000000000"))),
            "2023-11-14T22:13:20+00:00"
        );
        assert_eq!(
            format_suwayomi_upload_date(Some(&json!(1_700_000_000_i64))),
            "2023-11-14T22:13:20+00:00"
        );
        assert_eq!(
            format_suwayomi_upload_date(Some(&json!("2026-01-02T03:04:05Z"))),
            "2026-01-02T03:04:05Z"
        );
        assert_eq!(format_suwayomi_upload_date(Some(&json!(0))), "");
        assert_eq!(format_suwayomi_upload_date(Some(&json!(""))), "");
        assert_eq!(format_suwayomi_upload_date(Some(&json!("not-a-date"))), "");
        assert_eq!(format_suwayomi_upload_date(None), "");
    }
}
