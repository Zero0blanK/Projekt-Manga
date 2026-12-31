use super::*;


pub(crate) fn anilist_search_fallbacks(raw: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push_unique = |s: &str| {
        let collapsed: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
        if collapsed.len() < 2 {
            return;
        }
        if !out.iter().any(|e| e.eq_ignore_ascii_case(&collapsed)) {
            out.push(collapsed);
        }
    };

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return out;
    }
    push_unique(trimmed);

    // Normalize smart quotes/dashes and strip bracketed/parenthesized edition tags.
    let normalized = trimmed
        .replace(['\u{2018}', '\u{2019}', '\u{2032}'], "'")
        .replace(['\u{201C}', '\u{201D}'], "\"")
        .replace(['\u{2013}', '\u{2014}'], " - ");
    let mut cleaned = String::with_capacity(normalized.len());
    let mut bracket_depth: usize = 0;
    let mut paren_depth: usize = 0;
    for ch in normalized.chars() {
        match ch {
            '[' => bracket_depth += 1,
            ']' => bracket_depth = bracket_depth.saturating_sub(1),
            '(' => paren_depth += 1,
            ')' => paren_depth = paren_depth.saturating_sub(1),
            _ if bracket_depth == 0 && paren_depth == 0 => cleaned.push(ch),
            _ => cleaned.push(' '),
        }
    }
    let cleaned = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if !cleaned.is_empty() {
        push_unique(&cleaned);
    }

    let base = if cleaned.is_empty() {
        normalized.as_str()
    } else {
        cleaned.as_str()
    };
    for sep in [": ", " - ", " | ", " ~ ", " / "] {
        if let Some((head, _)) = base.split_once(sep) {
            if head.trim().len() >= 3 {
                push_unique(head);
                break;
            }
        }
    }

    let words: Vec<&str> = base.split_whitespace().collect();
    if words.len() > 5 {
        let half = ((words.len() + 1) / 2).clamp(3, 6);
        push_unique(&words[..half].join(" "));
    }
    if words.len() > 3 {
        push_unique(&words[..3].join(" "));
    }
    out
}

pub async fn search_media(
    http: &reqwest::Client,
    tracker_raw: &str,
    query: &str,
    kind: &str,
) -> Result<Vec<Value>, String> {
    let tracker = tracker_raw.to_ascii_uppercase();
    let media_type = if kind.eq_ignore_ascii_case("anime") {
        "ANIME"
    } else {
        "MANGA"
    };
    match tracker.as_str() {
        "ANILIST" => {
            let gql = r#"
                query ($search: String, $type: MediaType) {
                    Page(page: 1, perPage: 15) {
                        media(search: $search, type: $type) {
                            id
                            title { romaji english native }
                            coverImage { large }
                            format
                            status
                            chapters
                            episodes
                            startDate { year }
                            averageScore
                            siteUrl
                        }
                    }
                }
            "#;
            let candidates = anilist_search_fallbacks(query);
            for candidate in candidates {
                let resp = http
                    .post(ANILIST_ENDPOINT)
                    .json(&json!({ "query": gql, "variables": { "search": candidate, "type": media_type } }))
                    .send()
                    .await
                    .map_err(|e| format!("AniList search failed: {e}"))?;
                let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
                let list = data
                    .pointer("/data/Page/media")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                if !list.is_empty() {
                    return Ok(list
                        .into_iter()
                        .map(|m| {
                            let title = m
                                .pointer("/title/english")
                                .or_else(|| m.pointer("/title/romaji"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("Unknown");
                            json!({
                                "tracker_media_id": m.get("id").and_then(|v| v.as_i64()).unwrap_or(0).to_string(),
                                "title": title,
                                "cover_image_url": m.pointer("/coverImage/large").and_then(|v| v.as_str()),
                                "cover_url": m.pointer("/coverImage/large").and_then(|v| v.as_str()),
                                "format": m.get("format").and_then(|v| v.as_str()),
                                "status": m.get("status").and_then(|v| v.as_str()),
                                "total_units": m.get("chapters").or_else(|| m.get("episodes")).and_then(|v| v.as_i64()),
                                "total_chapters": m.get("chapters").or_else(|| m.get("episodes")).and_then(|v| v.as_i64()),
                                "start_year": m.pointer("/startDate/year").and_then(|v| v.as_i64()),
                                "year": m.pointer("/startDate/year").and_then(|v| v.as_i64()),
                                "url": m.get("siteUrl").and_then(|v| v.as_str()),
                            })
                        })
                        .collect());
                }
            }
            Ok(Vec::new())
        }
        "MYANIMELIST" => {
            let path = if media_type == "ANIME" { "anime" } else { "manga" };
            let resp = http
                .get(format!("{JIKAN_API}/{path}"))
                .query(&[("q", query), ("limit", "15")])
                .send()
                .await
                .map_err(|e| format!("MAL search failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let list = data.get("data").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            Ok(list
                .into_iter()
                .map(|m| {
                    json!({
                        "tracker_media_id": m.get("mal_id").and_then(|v| v.as_i64()).unwrap_or(0).to_string(),
                        "title": m.get("title").and_then(|v| v.as_str()).unwrap_or("Unknown"),
                        "cover_image_url": m.pointer("/images/jpg/large_image_url").and_then(|v| v.as_str()),
                        "cover_url": m.pointer("/images/jpg/large_image_url").and_then(|v| v.as_str()),
                        "status": m.get("status").and_then(|v| v.as_str()),
                        "total_units": m.get("chapters").or_else(|| m.get("episodes")).and_then(|v| v.as_i64()),
                        "total_chapters": m.get("chapters").or_else(|| m.get("episodes")).and_then(|v| v.as_i64()),
                        "url": m.get("url").and_then(|v| v.as_str()),
                    })
                })
                .collect())
        }
        "KITSU" => {
            let path = if media_type == "ANIME" { "anime" } else { "manga" };
            let resp = http
                .get(format!("{KITSU_API}/edge/{path}"))
                .query(&[("filter[text]", query), ("page[limit]", "15")])
                .send()
                .await
                .map_err(|e| format!("Kitsu search failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let list = data.get("data").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            Ok(list
                .into_iter()
                .map(|m| {
                    let attrs = m.get("attributes").cloned().unwrap_or(Value::Null);
                    json!({
                        "tracker_media_id": m.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                        "title": attrs.get("canonicalTitle").and_then(|v| v.as_str()).unwrap_or("Unknown"),
                        "cover_image_url": attrs.pointer("/posterImage/medium").and_then(|v| v.as_str()),
                        "cover_url": attrs.pointer("/posterImage/medium").and_then(|v| v.as_str()),
                        "status": attrs.get("status").and_then(|v| v.as_str()),
                        "total_units": attrs.get("chapterCount").or_else(|| attrs.get("episodeCount")).and_then(|v| v.as_i64()),
                        "total_chapters": attrs.get("chapterCount").or_else(|| attrs.get("episodeCount")).and_then(|v| v.as_i64()),
                    })
                })
                .collect())
        }
        "MANGAUPDATES" => {
            let resp = http
                .post(format!("{MANGAUPDATES_API}/series/search"))
                .json(&json!({ "search": query, "perpage": 15 }))
                .send()
                .await
                .map_err(|e| format!("MangaUpdates search failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let list = data.get("results").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            Ok(list
                .into_iter()
                .map(|m| {
                    let rec = m.get("record").cloned().unwrap_or(Value::Null);
                    json!({
                        "tracker_media_id": rec.get("series_id").and_then(|v| v.as_i64()).unwrap_or(0).to_string(),
                        "title": rec.get("title").and_then(|v| v.as_str()).unwrap_or("Unknown"),
                        "cover_image_url": rec.pointer("/image/url/thumb").and_then(|v| v.as_str()),
                        "cover_url": rec.pointer("/image/url/thumb").and_then(|v| v.as_str()),
                        "year": rec.get("year").and_then(|v| v.as_str()),
                        "url": rec.get("url").and_then(|v| v.as_str()),
                    })
                })
                .collect())
        }
        "SHIKIMORI" => {
            let path = if media_type == "ANIME" { "animes" } else { "mangas" };
            let resp = http
                .get(format!("{SHIKIMORI_API}/{path}"))
                .query(&[("search", query), ("limit", "15")])
                .send()
                .await
                .map_err(|e| format!("Shikimori search failed: {e}"))?;
            let list: Vec<Value> = resp.json().await.unwrap_or_default();
            Ok(list
                .into_iter()
                .map(|m| {
                    let img = m.pointer("/image/preview").and_then(|v| v.as_str()).map(|p| {
                        if p.starts_with("http") { p.to_string() } else { format!("https://shikimori.one{p}") }
                    });
                    json!({
                        "tracker_media_id": m["id"].as_i64().unwrap_or(0).to_string(),
                        "title": m["name"].as_str().unwrap_or("Unknown"),
                        "cover_image_url": img,
                        "status": m["status"].as_str(),
                        "total_units": m.get("chapters").or_else(|| m.get("episodes")).and_then(|v| v.as_i64()),
                    })
                })
                .collect())
        }
        "BANGUMI" => {
            let subj_type = if media_type == "ANIME" { 2 } else { 1 };
            let resp = http
                .post(format!("{BANGUMI_API}/v0/search/subjects"))
                .json(&json!({ "keyword": query, "filter": { "type": [subj_type] } }))
                .send()
                .await
                .map_err(|e| format!("Bangumi search failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let list = data["data"].as_array().cloned().unwrap_or_default();
            Ok(list
                .into_iter()
                .take(15)
                .map(|m| {
                    json!({
                        "tracker_media_id": m["id"].as_i64().unwrap_or(0).to_string(),
                        "title": m["name_cn"].as_str().filter(|s| !s.is_empty()).or_else(|| m["name"].as_str()).unwrap_or("Unknown"),
                        "cover_image_url": m.pointer("/images/medium").and_then(|v| v.as_str()),
                        "total_units": m["eps"].as_i64(),
                    })
                })
                .collect())
        }
        _ => Err(format!("Unsupported tracker \"{tracker}\"")),
    }
}

pub(super) fn decode_self_hosted_cred(raw: &str) -> Option<(String, String)> {
    let val: Value = serde_json::from_str(raw).ok()?;
    let base_url = val
        .get("base_url")
        .and_then(|v| v.as_str())
        .map(|s| s.trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())?;
    let api_key = val
        .get("api_key")
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
        .filter(|s| !s.is_empty())?;
    Some((base_url, api_key))
}

pub(super) async fn kavita_jwt(direct_http: &reqwest::Client, base_url: &str, api_key: &str) -> Result<String, String> {
    let resp = direct_http
        .post(format!("{base_url}/api/Plugin/authenticate"))
        .query(&[("apiKey", api_key), ("pluginName", "ProjektManga")])
        .send()
        .await
        .map_err(|e| format!("Kavita auth failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Kavita auth returned HTTP {}", resp.status().as_u16()));
    }
    let data: Value = resp.json().await.map_err(|e| format!("Kavita JSON error: {e}"))?;
    data.get("token")
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
        .ok_or_else(|| "Kavita did not return a JWT token".to_string())
}

pub(super) fn map_shelf_to_native(tracker: &str, shelf: &str, kind: &str) -> Option<&'static str> {
    let is_anime = kind.eq_ignore_ascii_case("anime");
    match (tracker, shelf.to_ascii_uppercase().as_str()) {
        ("ANILIST", "READING") => Some("CURRENT"),
        ("ANILIST", "COMPLETED") => Some("COMPLETED"),
        ("ANILIST", "ON_HOLD") => Some("PAUSED"),
        ("ANILIST", "DROPPED") => Some("DROPPED"),
        ("ANILIST", "PLAN") => Some("PLANNING"),
        ("MYANIMELIST", "READING") => Some(if is_anime { "watching" } else { "reading" }),
        ("MYANIMELIST", "COMPLETED") => Some("completed"),
        ("MYANIMELIST", "ON_HOLD") => Some("on_hold"),
        ("MYANIMELIST", "DROPPED") => Some("dropped"),
        ("MYANIMELIST", "PLAN") => Some(if is_anime { "plan_to_watch" } else { "plan_to_read" }),
        ("KITSU", "READING") => Some("current"),
        ("KITSU", "COMPLETED") => Some("completed"),
        ("KITSU", "ON_HOLD") => Some("on_hold"),
        ("KITSU", "DROPPED") => Some("dropped"),
        ("KITSU", "PLAN") => Some("planned"),
        ("SHIKIMORI", "READING") => Some("watching"),
        ("SHIKIMORI", "COMPLETED") => Some("completed"),
        ("SHIKIMORI", "ON_HOLD") => Some("on_hold"),
        ("SHIKIMORI", "DROPPED") => Some("dropped"),
        ("SHIKIMORI", "PLAN") => Some("planned"),
        ("BANGUMI", "PLAN") => Some("1"),
        ("BANGUMI", "COMPLETED") => Some("2"),
        ("BANGUMI", "READING") => Some("3"),
        ("BANGUMI", "ON_HOLD") => Some("4"),
        ("BANGUMI", "DROPPED") => Some("5"),
        ("MANGAUPDATES", "READING") => Some("0"),
        ("MANGAUPDATES", "PLAN") => Some("1"),
        ("MANGAUPDATES", "COMPLETED") => Some("2"),
        ("MANGAUPDATES", "ON_HOLD") => Some("3"),
        ("MANGAUPDATES", "DROPPED") => Some("4"),
        _ => None,
    }
}

pub(super) fn map_native_to_shelf(tracker: &str, native: &str) -> Option<&'static str> {
    match (tracker, native.to_ascii_uppercase().as_str()) {
        ("ANILIST", "CURRENT" | "REPEATING") => Some("READING"),
        ("ANILIST", "COMPLETED") => Some("COMPLETED"),
        ("ANILIST", "PAUSED") => Some("ON_HOLD"),
        ("ANILIST", "DROPPED") => Some("DROPPED"),
        ("ANILIST", "PLANNING") => Some("PLAN"),
        ("MYANIMELIST", "READING" | "WATCHING") => Some("READING"),
        ("MYANIMELIST", "COMPLETED") => Some("COMPLETED"),
        ("MYANIMELIST", "ON_HOLD") => Some("ON_HOLD"),
        ("MYANIMELIST", "DROPPED") => Some("DROPPED"),
        ("MYANIMELIST", "PLAN_TO_READ" | "PLAN_TO_WATCH") => Some("PLAN"),
        ("KITSU", "CURRENT") => Some("READING"),
        ("KITSU", "COMPLETED") => Some("COMPLETED"),
        ("KITSU", "ON_HOLD") => Some("ON_HOLD"),
        ("KITSU", "DROPPED") => Some("DROPPED"),
        ("KITSU", "PLANNED") => Some("PLAN"),
        ("SHIKIMORI", "WATCHING" | "REWATCHING") => Some("READING"),
        ("SHIKIMORI", "COMPLETED") => Some("COMPLETED"),
        ("SHIKIMORI", "ON_HOLD") => Some("ON_HOLD"),
        ("SHIKIMORI", "DROPPED") => Some("DROPPED"),
        ("SHIKIMORI", "PLANNED") => Some("PLAN"),
        ("BANGUMI", "1") => Some("PLAN"),
        ("BANGUMI", "2") => Some("COMPLETED"),
        ("BANGUMI", "3") => Some("READING"),
        ("BANGUMI", "4") => Some("ON_HOLD"),
        ("BANGUMI", "5") => Some("DROPPED"),
        ("MANGAUPDATES", "0") => Some("READING"),
        ("MANGAUPDATES", "1") => Some("PLAN"),
        ("MANGAUPDATES", "2") => Some("COMPLETED"),
        ("MANGAUPDATES", "3") => Some("ON_HOLD"),
        ("MANGAUPDATES", "4") => Some("DROPPED"),
        ("KOMGA" | "KAVITA", "UNREAD") => Some("PLAN"),
        ("KOMGA" | "KAVITA", "IN_PROGRESS") => Some("READING"),
        ("KOMGA" | "KAVITA", "READ") => Some("COMPLETED"),
        _ => None,
    }
}

/// Ensures the stored OAuth access token for `(user_id, tracker)` is fresh, refreshing it

/// Full tracker search supporting all 8 trackers including self-hosted `KOMGA` & `KAVITA`.
#[allow(clippy::too_many_arguments)]
pub async fn search_media_for_user(
    http: &reqwest::Client,
    direct_http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    port: u16,
    user_id: Option<&str>,
    tracker_raw: &str,
    query: &str,
    kind: &str,
) -> Result<Vec<Value>, String> {
    let tracker = tracker_raw.to_ascii_uppercase();
    if matches!(tracker.as_str(), "KOMGA" | "KAVITA") {
        if kind.eq_ignore_ascii_case("anime") {
            return Err(format!("{tracker} only supports manga tracking"));
        }
        let owner = resolve_tracker_owner(db_path, user_id).map_err(|_| "Sign in required".to_string())?;
        let token = ensure_valid_access_token(http, db_path, data_dir, port, &owner, &tracker).await?;
        let (base_url, api_key) = decode_self_hosted_cred(&token)
            .ok_or_else(|| format!("Invalid saved credentials for {tracker}"))?;
        if tracker == "KOMGA" {
            let resp = direct_http
                .get(format!("{base_url}/api/v1/series"))
                .header("X-API-Key", &api_key)
                .query(&[("search", query), ("size", "10")])
                .send()
                .await
                .map_err(|e| format!("Komga search failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Komga JSON error: {e}"))?;
            let list = data.get("content").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            return Ok(list
                .into_iter()
                .map(|s| {
                    let title = s
                        .pointer("/metadata/title")
                        .and_then(|v| v.as_str())
                        .filter(|t| !t.is_empty())
                        .or_else(|| s.get("name").and_then(|v| v.as_str()))
                        .unwrap_or("Unknown");
                    json!({
                        "tracker_media_id": s.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                        "title": title,
                        "cover_image_url": Value::Null,
                        "cover_url": Value::Null,
                    })
                })
                .collect());
        } else {
            let jwt = kavita_jwt(direct_http, &base_url, &api_key).await?;
            let resp = direct_http
                .get(format!("{base_url}/api/Search/search"))
                .header("Authorization", format!("Bearer {jwt}"))
                .query(&[("queryString", query)])
                .send()
                .await
                .map_err(|e| format!("Kavita search failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Kavita JSON error: {e}"))?;
            let list = data.get("series").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            return Ok(list
                .into_iter()
                .take(10)
                .map(|s| {
                    let title = s
                        .get("localizedName")
                        .and_then(|v| v.as_str())
                        .filter(|t| !t.is_empty())
                        .or_else(|| s.get("name").and_then(|v| v.as_str()))
                        .unwrap_or("Unknown");
                    json!({
                        "tracker_media_id": s.get("seriesId").and_then(|v| v.as_i64()).unwrap_or(0).to_string(),
                        "title": title,
                        "cover_image_url": Value::Null,
                        "cover_url": Value::Null,
                    })
                })
                .collect());
        }
    }
    search_media(http, tracker_raw, query, kind).await
}

