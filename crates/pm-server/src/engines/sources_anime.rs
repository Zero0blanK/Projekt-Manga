use super::*;

impl EngineManager {
    // â”€â”€â”€ Live Anime Engine (`aniyomi-*`) Sources â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

    pub async fn list_anime_sources(&self) -> Vec<Value> {
        let mut live_answered = false;
        let mut exts: Vec<Value> = if let Some((base, token)) = self.anime_engine_connection().await {
            match self
                .http
                .get(format!("{base}/extensions"))
                .bearer_auth(&token)
                .send()
                .await
            {
                Ok(resp) if resp.status().is_success() => {
                    if let Ok(live) = resp.json::<Vec<Value>>().await {
                        live_answered = true;
                        write_standby_json(
                            &self.anime_dir().join("cached-extensions.json"),
                            &Value::Array(live.clone()),
                        );
                        live
                    } else {
                        vec![]
                    }
                }
                _ => vec![],
            }
        } else {
            vec![]
        };
        if !live_answered {
            exts = read_disk_proma_extensions(&self.anime_dir(), "anime");
            if exts.is_empty() {
                exts = read_cached_anime_extensions(&self.anime_dir());
            }
        }
        let mut out = Vec::new();
        for ext in exts {
            let ext_nsfw = ext.get("nsfw").and_then(|v| v.as_bool()).unwrap_or(false);
            let ext_pkg = ext.get("pkg").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(srcs) = ext.get("sources").and_then(|v| v.as_array()) {
                for s in srcs {
                    let Some(raw_id) = s
                        .get("id")
                        .and_then(|v| {
                            v.as_str()
                                .map(ToString::to_string)
                                .or_else(|| v.as_i64().map(|n| n.to_string()))
                        })
                    else {
                        continue;
                    };
                    out.push(json!({
                        "id": format!("aniyomi-{raw_id}"),
                        "name": s.get("name").and_then(|v| v.as_str()).unwrap_or(&raw_id),
                        "lang": s.get("lang").and_then(|v| v.as_str()).unwrap_or("en"),
                        "base_url": s.get("baseUrl").and_then(|v| v.as_str()).unwrap_or(""),
                        "isNSFW": s.get("nsfw").and_then(|v| v.as_bool()).unwrap_or(ext_nsfw),
                        "provider": "anime-engine",
                        "kind": "anime",
                        "pkg": ext_pkg,
                        "supportsLatest": s.get("supportsLatest").and_then(|v| v.as_bool()).unwrap_or(true),
                    }));
                }
            }
        }
        out
    }

    async fn fetch_anime_raw_filters(&self, raw_id: &str) -> Result<Vec<engine_filters::RawFilter>, String> {
        let cache_key = format!("anime:{raw_id}");
        if let Some(cached) = self.cached_raw_filters(&cache_key) {
            return Ok(cached);
        }
        let _activity = self.begin_activity(ManagedEngine::Anime).await;
        let (base, token) = self.ensure_anime_engine_connection().await?;
        let url = format!("{base}/sources/{}/filters", urlencoding_seg(raw_id));
        let resp = self
            .http
            .get(&url)
            .bearer_auth(&token)
            .timeout(self.solver.request_timeout(30))
            .send()
            .await
            .map_err(|e| format!("Anime engine filters request failed: {e}"))?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            self.store_raw_filters(cache_key, Vec::new());
            return Ok(Vec::new());
        }
        if !resp.status().is_success() {
            return Err(format!(
                "Anime engine filters answered HTTP {}",
                resp.status().as_u16()
            ));
        }
        let raw_json: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
        let parsed = engine_filters::parse_raw_filters(&raw_json);
        self.store_raw_filters(cache_key, parsed.clone());
        Ok(parsed)
    }

    pub async fn anime_source_filters(&self, raw_id: &str) -> Result<Value, String> {
        let raw = self.fetch_anime_raw_filters(raw_id).await?;
        Ok(Value::Array(engine_filters::to_manga_filters(&raw)))
    }

    pub async fn anime_source_page(
        &self,
        raw_id: &str,
        mode: &str, // "popular" | "latest" | "search"
        query: Option<&str>,
        cursor: Option<&str>,
        filters: Option<&Value>,
    ) -> Result<Value, String> {
        let _activity = self.begin_activity(ManagedEngine::Anime).await;
        let (base, token) = self.ensure_anime_engine_connection().await?;
        let page: u32 = cursor.and_then(|c| c.parse().ok()).filter(|&n| n >= 1).unwrap_or(1);

        let changes = if engine_filters::has_active_filters(filters) {
            let raw = self.fetch_anime_raw_filters(raw_id).await?;
            engine_filters::to_filter_changes(&raw, filters.unwrap_or(&Value::Null))
        } else {
            Vec::new()
        };

        let send_req = |base: &str, token: &str| {
            let req = if !changes.is_empty() {
                let url = format!(
                    "{base}/sources/{}/search?page={page}",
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
                    "search" => format!(
                        "{base}/sources/{}/search?q={}&page={page}",
                        urlencoding_seg(raw_id),
                        urlencoding_seg(query.unwrap_or(""))
                    ),
                    "latest" => format!("{base}/sources/{}/latest?page={page}", urlencoding_seg(raw_id)),
                    _ => format!("{base}/sources/{}/popular?page={page}", urlencoding_seg(raw_id)),
                };
                self.http
                    .get(&url)
                    .bearer_auth(token)
                    .timeout(self.solver.request_timeout(60))
            };
            req.send()
        };
        let resp = match send_req(&base, &token).await {
            Ok(r) => r,
            Err(_) => {
                let (base2, token2) = self.ensure_anime_engine_connection().await?;
                send_req(&base2, &token2)
                    .await
                    .map_err(|e| format!("Anime engine request failed: {e}"))?
            }
        };
        if !resp.status().is_success() {
            return Err(format!("Anime engine answered HTTP {}", resp.status().as_u16()));
        }
        let dto: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
        let full_src_id = format!("aniyomi-{raw_id}");
        let items: Vec<Value> = dto
            .get("animes")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .take(200)
                    .filter_map(|a| {
                        let raw_url = a.get("url").and_then(|v| v.as_str())?;
                        let key = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw_url.as_bytes());
                        Some(json!({
                            "id": key,
                            "slug": key,
                            "title": a.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled"),
                            "source": &full_src_id,
                            "thumbnail_url": a.get("thumbnailUrl").and_then(|v| v.as_str()).unwrap_or(""),
                        }))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let has_next = dto.get("hasNextPage").and_then(|v| v.as_bool()).unwrap_or(false) && !items.is_empty();
        let mut out = json!({ "items": items, "hasMore": has_next });
        if has_next {
            out.as_object_mut()
                .unwrap()
                .insert("nextCursor".to_string(), json!((page + 1).to_string()));
        }
        Ok(out)
    }
}

fn extract_proma_http_error(status: reqwest::StatusCode, body: &str, op: &str) -> String {
    if let Ok(v) = serde_json::from_str::<Value>(body) {
        for key in ["error", "message", "detail"] {
            if let Some(msg) = v.get(key).and_then(|s| s.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                return format!("{op} failed (HTTP {}): {msg}", status.as_u16());
            }
        }
    }
    let snippet = body.trim();
    if snippet.is_empty() {
        format!("{op} failed (HTTP {})", status.as_u16())
    } else {
        let short: String = snippet.chars().take(240).collect();
        format!("{op} failed (HTTP {}): {short}", status.as_u16())
    }
}

pub(super) fn format_proma_manga_chapters(ch_list: Vec<Value>) -> Vec<Value> {
    ch_list
        .into_iter()
        .filter_map(|c| {
            let u = c.get("url").and_then(|v| v.as_str())?;
            let ck = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(u.as_bytes());
            let ms = c.get("dateUpload").and_then(|v| v.as_i64()).unwrap_or(0);
            let release_date = if ms > 0 {
                chrono::DateTime::from_timestamp_millis(ms)
                    .map(|d| d.to_rfc3339())
                    .unwrap_or_default()
            } else {
                String::new()
            };
            Some(json!({
                "id": ck,
                "name": c.get("name").and_then(|v| v.as_str()).unwrap_or("Chapter"),
                "url": u,
                "chapter_number": c.get("chapterNumber").and_then(|v| v.as_f64()).unwrap_or(0.0),
                "scanlator": c.get("scanlator"),
                "last_page_read": 0,
                "release_date": release_date,
                "pages": [],
            }))
        })
        .collect()
}

fn format_proma_anime_episodes(ep_list: Vec<Value>) -> Vec<Value> {
    let ep_len = ep_list.len();
    ep_list
        .into_iter()
        .enumerate()
        .filter_map(|(i, ep)| {
            let u = ep.get("url").and_then(|v| v.as_str())?;
            let ek = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(u.as_bytes());
            let num = ep
                .get("episodeNumber")
                .and_then(|v| v.as_f64())
                .filter(|&n| n > 0.0)
                .unwrap_or((ep_len - i) as f64);
            let ms = ep.get("dateUpload").and_then(|v| v.as_i64()).unwrap_or(0);
            let release_date = if ms > 0 {
                chrono::DateTime::from_timestamp_millis(ms)
                    .map(|d| d.to_rfc3339())
                    .unwrap_or_default()
            } else {
                String::new()
            };
            Some(json!({
                "id": ek,
                "name": ep.get("name").and_then(|v| v.as_str()).unwrap_or("Episode"),
                "url": u,
                "chapter_number": num,
                "scanlator": ep.get("scanlator"),
                "last_page_read": 0,
                "release_date": release_date,
                "pages": [],
            }))
        })
        .collect()
}

pub(super) fn decode_proma_url_key(slug_key: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(slug_key.as_bytes())
        .ok()
        .and_then(|b| String::from_utf8(b).ok())
        .unwrap_or_else(|| slug_key.to_string())
}

impl EngineManager {
    pub(super) async fn post_proma_json(&self, path: &str, payload: &Value, op: &str) -> Result<Value, String> {
        let _activity = self.begin_activity(ManagedEngine::Anime).await;
        let (base, token) = self.ensure_anime_engine_connection().await?;
        let resp = match self
            .http
            .post(format!("{base}{path}"))
            .bearer_auth(&token)
            .timeout(self.solver.request_timeout(60))
            .json(payload)
            .send()
            .await
        {
            Ok(r) => r,
            Err(_) => {
                // Retry once after waking ProMa-Engines in case it exited/restarted mid-flight.
                let (base2, token2) = self.ensure_anime_engine_connection().await?;
                self.http
                    .post(format!("{base2}{path}"))
                    .bearer_auth(&token2)
                    .timeout(self.solver.request_timeout(60))
                    .json(payload)
                    .send()
                    .await
                    .map_err(|e| format!("{op} failed: {e}"))?
            }
        };
        let status = resp.status();
        let body = resp.text().await.map_err(|e| format!("{op} read failed: {e}"))?;
        if !status.is_success() {
            return Err(extract_proma_http_error(status, &body, op));
        }
        serde_json::from_str::<Value>(&body).map_err(|e| format!("{op} returned invalid JSON: {e}"))
    }

    pub async fn anime_source_episodes(&self, raw_id: &str, slug_key: &str) -> Result<Vec<Value>, String> {
        let decoded = decode_proma_url_key(slug_key);
        let src_seg = urlencoding_seg(raw_id);
        let raw = self
            .post_proma_json(
                &format!("/sources/{src_seg}/episodes"),
                &json!({ "url": decoded }),
                "Anime episodes",
            )
            .await?;
        let ep_list = raw
            .as_array()
            .cloned()
            .ok_or_else(|| "Anime episodes returned a non-array response".to_string())?;
        Ok(format_proma_anime_episodes(ep_list))
    }

    pub async fn anime_source_details(&self, raw_id: &str, slug_key: &str) -> Result<Value, String> {
        let decoded = decode_proma_url_key(slug_key);
        let src_seg = urlencoding_seg(raw_id);
        let anime = self
            .post_proma_json(
                &format!("/sources/{src_seg}/details"),
                &json!({ "url": decoded }),
                "Anime details",
            )
            .await?;
        let ep_raw = self
            .post_proma_json(
                &format!("/sources/{src_seg}/episodes"),
                &json!({ "url": decoded }),
                "Anime episodes",
            )
            .await?;
        let ep_list = ep_raw
            .as_array()
            .cloned()
            .ok_or_else(|| "Anime episodes returned a non-array response".to_string())?;
        let chapters = format_proma_anime_episodes(ep_list);

        let status = match anime.get("status").and_then(|v| v.as_i64()).unwrap_or(0) {
            1 => "ONGOING",
            2 | 4 => "COMPLETED",
            5 => "CANCELLED",
            6 => "HIATUS",
            _ => "UNKNOWN",
        };
        let split_csv = |s: Option<&str>| -> Vec<String> {
            s.unwrap_or("")
                .split(',')
                .map(str::trim)
                .filter(|x| !x.is_empty())
                .map(ToString::to_string)
                .collect()
        };
        Ok(json!({
            "id": slug_key,
            "slug": slug_key,
            "title": anime.get("title").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or("Untitled"),
            "source": format!("aniyomi-{raw_id}"),
            "thumbnail_url": anime.get("thumbnailUrl").and_then(|v| v.as_str()).unwrap_or(""),
            "url": decoded,
            "author": split_csv(anime.get("author").and_then(|v| v.as_str())),
            "artist": split_csv(anime.get("artist").and_then(|v| v.as_str())),
            "description": anime.get("description").and_then(|v| v.as_str()).unwrap_or(""),
            "genres": split_csv(anime.get("genre").and_then(|v| v.as_str())),
            "status": status,
            "chapters": chapters,
        }))
    }

    pub async fn anime_source_videos(
        &self,
        raw_id: &str,
        episode_key: &str,
        first_only: bool,
    ) -> Result<Value, String> {
        let _activity = self.begin_activity(ManagedEngine::Anime).await;
        let (base, token) = self.ensure_anime_engine_connection().await?;
        let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(episode_key.as_bytes())
            .ok()
            .and_then(|b| String::from_utf8(b).ok())
            .unwrap_or_else(|| episode_key.to_string());
        let qs = if first_only { "?first=1" } else { "" };
        let resp = self
            .http
            .post(format!("{base}/sources/{}/videos{qs}", urlencoding_seg(raw_id)))
            .bearer_auth(&token)
            .timeout(self.solver.request_timeout(120))
            .json(&json!({ "url": decoded }))
            .send()
            .await
            .map_err(|e| format!("Anime videos failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Anime engine answered HTTP {}", resp.status().as_u16()));
        }
        let videos: Vec<Value> = resp.json().await.unwrap_or_default();
        let mut streams = Vec::new();
        let mut subtitles = Vec::new();
        let mut seen_streams = std::collections::HashSet::<String>::new();
        let mut seen_subs = std::collections::HashSet::<String>::new();
        for v in videos {
            let Some(url) = v.get("url").and_then(|x| x.as_str()).map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            let headers = v.get("headers").cloned().unwrap_or_else(|| json!({}));
            if let Some(subs) = v.get("subtitles").and_then(|x| x.as_array()) {
                for s in subs {
                    if let Some(su) = s.get("url").and_then(|x| x.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                        if !seen_subs.insert(su.to_string()) {
                            continue;
                        }
                        let fmt = if su.to_ascii_lowercase().contains(".srt") {
                            "srt"
                        } else {
                            "vtt"
                        };
                        subtitles.push(json!({
                            "url": su,
                            "lang": s.get("lang").and_then(|x| x.as_str()).unwrap_or("Unknown"),
                            "format": fmt,
                            "headers": headers,
                        }));
                    }
                }
            }
            let quality = v.get("quality").and_then(|x| x.as_str()).unwrap_or("Default");
            if !seen_streams.insert(format!("{url}\0{quality}")) {
                continue;
            }
            let mut audio_tracks: Vec<Value> = v
                .get("audioTracks")
                .or_else(|| v.get("audios"))
                .and_then(|x| x.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|track| {
                            let tu = track.get("url").and_then(|x| x.as_str()).map(str::trim).filter(|s| !s.is_empty())?;
                            Some(json!({
                                "url": tu,
                                "lang": track.get("lang").and_then(|x| x.as_str()).unwrap_or("Audio"),
                                "headers": headers,
                            }))
                        })
                        .take(20)
                        .collect()
                })
                .unwrap_or_default();
            let lower_url = url.to_ascii_lowercase();
            let is_hls = !audio_tracks.is_empty()
                || lower_url.contains(".m3u8")
                || lower_url.contains("m3u8")
                || v.get("type")
                    .and_then(|x| x.as_str())
                    .is_some_and(|t| t.eq_ignore_ascii_case("hls"));
            if is_hls && audio_tracks.is_empty() {
                let hdr_map: std::collections::HashMap<String, String> = headers
                    .as_object()
                    .map(|m| {
                        m.iter()
                            .filter_map(|(k, val)| val.as_str().map(|s| (k.clone(), s.to_string())))
                            .collect()
                    })
                    .unwrap_or_default();
                let recovered = crate::media_proxy::recover_demuxed_hls_audio(&self.http, url, &hdr_map).await;
                for (au, lang) in recovered.into_iter().take(20) {
                    audio_tracks.push(json!({
                        "url": au,
                        "lang": lang,
                        "headers": headers,
                    }));
                }
            }
            let mut stream_obj = json!({
                "url": url,
                "type": if is_hls { "hls" } else { "mp4" },
                "quality": quality,
                "headers": headers,
            });
            if !audio_tracks.is_empty() {
                stream_obj
                    .as_object_mut()
                    .unwrap()
                    .insert("audioTracks".to_string(), Value::Array(audio_tracks));
            }
            streams.push(stream_obj);
        }
        Ok(json!({ "streams": streams, "subtitles": subtitles }))
    }

}
