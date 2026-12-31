use super::*;
use super::search::*;

#[derive(Debug, Clone)]
pub struct RemoteTrackerEntry {
    pub shelf_status: Option<String>,
    pub progress: Option<i64>,
    pub score: Option<i64>,
}

pub(super) async fn fetch_remote_entry(
    http: &reqwest::Client,
    direct_http: &reqwest::Client,
    tracker: &str,
    token: &str,
    media_id: &str,
    kind: &str,
) -> Result<Option<RemoteTrackerEntry>, String> {
    let is_anime = kind.eq_ignore_ascii_case("anime");
    match tracker {
        "ANILIST" => {
            let mid: i64 = media_id.parse().map_err(|_| "Invalid AniList id")?;
            let q = "query ($mediaId: Int) { Media(id: $mediaId) { mediaListEntry { status progress score(format: POINT_100) } } }";
            let resp = http
                .post(ANILIST_ENDPOINT)
                .header("Authorization", format!("Bearer {token}"))
                .json(&json!({ "query": q, "variables": { "mediaId": mid } }))
                .send()
                .await
                .map_err(|e| format!("AniList fetch failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let Some(entry) = data.pointer("/data/Media/mediaListEntry").filter(|v| v.is_object()) else {
                return Ok(None);
            };
            let shelf = entry
                .get("status")
                .and_then(|v| v.as_str())
                .and_then(|s| map_native_to_shelf("ANILIST", s))
                .map(ToString::to_string);
            let progress = entry.get("progress").and_then(|v| v.as_i64());
            let score = entry.get("score").and_then(|v| v.as_f64()).filter(|s| *s > 0.0).map(|s| s.round() as i64);
            Ok(Some(RemoteTrackerEntry { shelf_status: shelf, progress, score }))
        }
        "MYANIMELIST" => {
            let mid: u64 = media_id.parse().map_err(|_| "Invalid MAL id")?;
            let res = if is_anime { "anime" } else { "manga" };
            let resp = http
                .get(format!("{MAL_API}/{res}/{mid}"))
                .header("Authorization", format!("Bearer {token}"))
                .query(&[("fields", "my_list_status")])
                .send()
                .await
                .map_err(|e| format!("MAL fetch failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let Some(st) = data.get("my_list_status").filter(|v| v.is_object()) else {
                return Ok(None);
            };
            let shelf = st
                .get("status")
                .and_then(|v| v.as_str())
                .and_then(|s| map_native_to_shelf("MYANIMELIST", s))
                .map(ToString::to_string);
            let progress = st
                .get(if is_anime { "num_episodes_watched" } else { "num_chapters_read" })
                .and_then(|v| v.as_i64());
            let score = st.get("score").and_then(|v| v.as_i64()).filter(|s| *s > 0).map(|s| s * 10);
            Ok(Some(RemoteTrackerEntry { shelf_status: shelf, progress, score }))
        }
        "KITSU" => {
            let me_resp = http
                .get(format!("{KITSU_API}/edge/users?filter[self]=true&fields[users]=name"))
                .header("Authorization", format!("Bearer {token}"))
                .header("Accept", "application/vnd.api+json")
                .send()
                .await
                .map_err(|e| format!("Kitsu user fetch failed: {e}"))?;
            let me: Value = me_resp.json().await.map_err(|e| format!("Kitsu JSON error: {e}"))?;
            let Some(uid) = me.pointer("/data/0/id").and_then(|v| v.as_str()) else {
                return Ok(None);
            };
            let media_kind = if is_anime { "anime" } else { "manga" };
            let id_filter = if is_anime { "filter[animeId]" } else { "filter[mangaId]" };
            let resp = http
                .get(format!("{KITSU_API}/edge/library-entries"))
                .header("Authorization", format!("Bearer {token}"))
                .header("Accept", "application/vnd.api+json")
                .query(&[
                    ("filter[userId]", uid),
                    (id_filter, media_id),
                    ("filter[kind]", media_kind),
                    ("fields[libraryEntries]", "status,progress,ratingTwenty"),
                ])
                .send()
                .await
                .map_err(|e| format!("Kitsu entry fetch failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Kitsu JSON error: {e}"))?;
            let Some(attrs) = data.pointer("/data/0/attributes").filter(|v| v.is_object()) else {
                return Ok(None);
            };
            let shelf = attrs
                .get("status")
                .and_then(|v| v.as_str())
                .and_then(|s| map_native_to_shelf("KITSU", s))
                .map(ToString::to_string);
            let progress = attrs.get("progress").and_then(|v| v.as_i64());
            let score = attrs.get("ratingTwenty").and_then(|v| v.as_i64()).filter(|r| *r > 0).map(|r| r * 5);
            Ok(Some(RemoteTrackerEntry { shelf_status: shelf, progress, score }))
        }
        "MANGAUPDATES" => {
            let sid: u64 = media_id.parse().map_err(|_| "Invalid MangaUpdates id")?;
            let resp = http
                .get(format!("{MANGAUPDATES_API}/lists/series/{sid}"))
                .header("Authorization", format!("Bearer {token}"))
                .send()
                .await
                .map_err(|e| format!("MangaUpdates fetch failed: {e}"))?;
            if resp.status().as_u16() == 404 {
                return Ok(None);
            }
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let list_id_str = data.get("list_id").and_then(|v| v.as_i64()).map(|n| n.to_string());
            let shelf = list_id_str
                .as_deref()
                .and_then(|s| map_native_to_shelf("MANGAUPDATES", s))
                .map(ToString::to_string);
            let progress = data.pointer("/status/chapter").and_then(|v| v.as_f64()).map(|f| f.floor() as i64);
            let rating = http
                .get(format!("{MANGAUPDATES_API}/series/{sid}/rating"))
                .header("Authorization", format!("Bearer {token}"))
                .send()
                .await
                .ok()
                .filter(|r| r.status().is_success());
            let score = if let Some(r) = rating {
                r.json::<Value>()
                    .await
                    .ok()
                    .and_then(|v| v.get("rating").and_then(|x| x.as_f64()))
                    .filter(|s| *s > 0.0)
                    .map(|s| (s * 10.0).round() as i64)
            } else {
                None
            };
            Ok(Some(RemoteTrackerEntry { shelf_status: shelf, progress, score }))
        }
        "SHIKIMORI" => {
            let sid: u64 = media_id.parse().map_err(|_| "Invalid Shikimori id")?;
            let field = if is_anime { "animes" } else { "mangas" };
            let q = format!("query ($ids: String!) {{ {field}(ids: $ids, limit: 1) {{ userRate {{ id status chapters episodes score }} }} }}");
            let resp = http
                .post("https://shikimori.one/api/graphql")
                .header("Authorization", format!("Bearer {token}"))
                .header("User-Agent", "ProjektManga/2.0")
                .json(&json!({ "query": q, "variables": { "ids": sid.to_string() } }))
                .send()
                .await
                .map_err(|e| format!("Shikimori fetch failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let Some(rate) = data.pointer(&format!("/data/{field}/0/userRate")).filter(|v| v.is_object()) else {
                return Ok(None);
            };
            let shelf = rate
                .get("status")
                .and_then(|v| v.as_str())
                .and_then(|s| map_native_to_shelf("SHIKIMORI", s))
                .map(ToString::to_string);
            let progress = rate
                .get(if is_anime { "episodes" } else { "chapters" })
                .and_then(|v| v.as_i64());
            let score = rate.get("score").and_then(|v| v.as_i64()).filter(|s| *s > 0).map(|s| s * 10);
            Ok(Some(RemoteTrackerEntry { shelf_status: shelf, progress, score }))
        }
        "BANGUMI" => {
            let sid: u64 = media_id.parse().map_err(|_| "Invalid Bangumi id")?;
            let me_resp = http
                .get(format!("{BANGUMI_API}/v0/me"))
                .header("Authorization", format!("Bearer {token}"))
                .header("User-Agent", "ProjektManga/2.0")
                .send()
                .await
                .map_err(|e| format!("Bangumi /me failed: {e}"))?;
            let me: Value = me_resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let user_key = me
                .get("username")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .or_else(|| me.get("id").and_then(|v| v.as_i64()).map(|n| n.to_string()))
                .ok_or("Bangumi user unknown")?;
            let resp = http
                .get(format!("{BANGUMI_API}/v0/users/{user_key}/collections/{sid}"))
                .header("Authorization", format!("Bearer {token}"))
                .header("User-Agent", "ProjektManga/2.0")
                .send()
                .await
                .map_err(|e| format!("Bangumi collection fetch failed: {e}"))?;
            if resp.status().as_u16() == 404 {
                return Ok(None);
            }
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let t_str = data.get("type").and_then(|v| v.as_i64()).map(|n| n.to_string());
            let shelf = t_str
                .as_deref()
                .and_then(|s| map_native_to_shelf("BANGUMI", s))
                .map(ToString::to_string);
            let progress = data.get("ep_status").and_then(|v| v.as_i64());
            let score = data.get("rate").and_then(|v| v.as_i64()).filter(|r| *r > 0).map(|r| r * 10);
            Ok(Some(RemoteTrackerEntry { shelf_status: shelf, progress, score }))
        }
        "KOMGA" => {
            let (base_url, api_key) = decode_self_hosted_cred(token).ok_or("Invalid Komga credentials")?;
            let resp = direct_http
                .get(format!("{base_url}/api/v2/series/{media_id}/read-progress/tachiyomi"))
                .header("X-API-Key", &api_key)
                .send()
                .await
                .map_err(|e| format!("Komga progress failed: {e}"))?;
            let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
            let books = data.get("booksCount").and_then(|v| v.as_i64()).unwrap_or(0);
            let read = data.get("booksReadCount").and_then(|v| v.as_i64()).unwrap_or(0);
            let in_prog = data.get("booksInProgressCount").and_then(|v| v.as_i64()).unwrap_or(0);
            let native = if books > 0 && read >= books {
                "READ"
            } else if read > 0 || in_prog > 0 {
                "IN_PROGRESS"
            } else {
                "UNREAD"
            };
            let progress = data
                .get("lastReadContinuousNumberSort")
                .and_then(|v| v.as_f64())
                .map(|f| f.max(0.0).floor() as i64)
                .unwrap_or(0);
            Ok(Some(RemoteTrackerEntry {
                shelf_status: map_native_to_shelf("KOMGA", native).map(ToString::to_string),
                progress: Some(progress),
                score: None,
            }))
        }
        "KAVITA" => {
            let (base_url, api_key) = decode_self_hosted_cred(token).ok_or("Invalid Kavita credentials")?;
            let jwt = kavita_jwt(direct_http, &base_url, &api_key).await?;
            let series_resp = direct_http
                .get(format!("{base_url}/api/Series/{media_id}"))
                .header("Authorization", format!("Bearer {jwt}"))
                .send()
                .await
                .map_err(|e| format!("Kavita series failed: {e}"))?;
            let series: Value = series_resp.json().await.unwrap_or(Value::Null);
            let pages = series.get("pages").and_then(|v| v.as_i64()).unwrap_or(0);
            let pages_read = series.get("pagesRead").and_then(|v| v.as_i64()).unwrap_or(0);
            let native = if pages > 0 && pages_read >= pages {
                "READ"
            } else if pages_read > 0 {
                "IN_PROGRESS"
            } else {
                "UNREAD"
            };
            let latest_resp = direct_http
                .get(format!("{base_url}/api/Tachiyomi/latest-chapter"))
                .header("Authorization", format!("Bearer {jwt}"))
                .query(&[("seriesId", media_id)])
                .send()
                .await
                .ok();
            let progress = if let Some(r) = latest_resp.filter(|r| r.status().as_u16() == 200) {
                r.json::<Value>()
                    .await
                    .ok()
                    .and_then(|v| {
                        v.get("minNumber")
                            .and_then(|n| n.as_f64())
                            .or_else(|| v.get("number").and_then(|s| s.as_str()).and_then(|s| s.parse().ok()))
                    })
                    .filter(|n| n.is_finite() && *n > 0.0)
                    .map(|n| n.floor() as i64)
                    .unwrap_or(0)
            } else {
                0
            };
            Ok(Some(RemoteTrackerEntry {
                shelf_status: map_native_to_shelf("KAVITA", native).map(ToString::to_string),
                progress: Some(progress),
                score: None,
            }))
        }
        _ => Ok(None),
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn push_remote_update(
    http: &reqwest::Client,
    direct_http: &reqwest::Client,
    tracker: &str,
    token: &str,
    media_id: &str,
    kind: &str,
    progress: Option<i64>,
    shelf_status: Option<&str>,
    score_100: Option<i64>,
) -> bool {
    let is_anime = kind.eq_ignore_ascii_case("anime");
    match tracker {
        "ANILIST" => {
            let Ok(mid) = media_id.parse::<i64>() else {
                return false;
            };
            let mut vars = serde_json::Map::new();
            vars.insert("mediaId".to_string(), json!(mid));
            if let Some(p) = progress {
                vars.insert("progress".to_string(), json!(p));
            }
            if let Some(sh) = shelf_status.and_then(|s| map_shelf_to_native("ANILIST", s, kind)) {
                vars.insert("status".to_string(), json!(sh));
            }
            if let Some(sc) = score_100 {
                vars.insert("scoreRaw".to_string(), json!(sc.clamp(0, 100)));
            }
            let q = "mutation ($mediaId: Int, $progress: Int, $status: MediaListStatus, $scoreRaw: Int) { SaveMediaListEntry(mediaId: $mediaId, progress: $progress, status: $status, scoreRaw: $scoreRaw) { id progress } }";
            http.post(ANILIST_ENDPOINT)
                .header("Authorization", format!("Bearer {token}"))
                .json(&json!({ "query": q, "variables": Value::Object(vars) }))
                .send()
                .await
                .is_ok_and(|r| r.status().is_success())
        }
        "MYANIMELIST" => {
            let Ok(mid) = media_id.parse::<u64>() else {
                return false;
            };
            let res = if is_anime { "anime" } else { "manga" };
            let mut form: Vec<(&str, String)> = Vec::new();
            if let Some(p) = progress {
                let field = if is_anime { "num_episodes_watched" } else { "num_chapters_read" };
                form.push((field, p.to_string()));
            }
            if let Some(sh) = shelf_status.and_then(|s| map_shelf_to_native("MYANIMELIST", s, kind)) {
                form.push(("status", sh.to_string()));
            }
            if let Some(sc) = score_100 {
                let mal_score = ((sc as f64) / 10.0).round().clamp(0.0, 10.0) as i64;
                form.push(("score", mal_score.to_string()));
            }
            if form.is_empty() {
                return true;
            }
            http.patch(format!("{MAL_API}/{res}/{mid}/my_list_status"))
                .header("Authorization", format!("Bearer {token}"))
                .form(&form)
                .send()
                .await
                .is_ok_and(|r| r.status().is_success())
        }
        "KITSU" => {
            let Ok(me_resp) = http
                .get(format!("{KITSU_API}/edge/users?filter[self]=true&fields[users]=name"))
                .header("Authorization", format!("Bearer {token}"))
                .header("Accept", "application/vnd.api+json")
                .send()
                .await
            else {
                return false;
            };
            let Ok(me) = me_resp.json::<Value>().await else {
                return false;
            };
            let Some(uid) = me.pointer("/data/0/id").and_then(|v| v.as_str()) else {
                return false;
            };
            let media_kind = if is_anime { "anime" } else { "manga" };
            let id_filter = if is_anime { "filter[animeId]" } else { "filter[mangaId]" };
            let existing_id = http
                .get(format!("{KITSU_API}/edge/library-entries"))
                .header("Authorization", format!("Bearer {token}"))
                .header("Accept", "application/vnd.api+json")
                .query(&[
                    ("filter[userId]", uid),
                    (id_filter, media_id),
                    ("filter[kind]", media_kind),
                ])
                .send()
                .await
                .ok()
                .and_then(|r| if r.status().is_success() { Some(r) } else { None });
            let existing_entry_id = if let Some(r) = existing_id {
                r.json::<Value>()
                    .await
                    .ok()
                    .and_then(|v| v.pointer("/data/0/id").and_then(|x| x.as_str()).map(ToString::to_string))
            } else {
                None
            };
            let mut attrs = serde_json::Map::new();
            if let Some(p) = progress {
                attrs.insert("progress".to_string(), json!(p));
            }
            if let Some(sh) = shelf_status.and_then(|s| map_shelf_to_native("KITSU", s, kind)) {
                attrs.insert("status".to_string(), json!(sh));
            }
            if let Some(sc) = score_100 {
                if sc <= 0 {
                    attrs.insert("ratingTwenty".to_string(), Value::Null);
                } else {
                    let r20 = ((sc as f64) / 5.0).round().clamp(2.0, 20.0) as i64;
                    attrs.insert("ratingTwenty".to_string(), json!(r20));
                }
            }
            if let Some(eid) = existing_entry_id {
                http.patch(format!("{KITSU_API}/edge/library-entries/{eid}"))
                    .header("Authorization", format!("Bearer {token}"))
                    .header("Content-Type", "application/vnd.api+json")
                    .header("Accept", "application/vnd.api+json")
                    .json(&json!({ "data": { "id": eid, "type": "libraryEntries", "attributes": Value::Object(attrs) } }))
                    .send()
                    .await
                    .is_ok_and(|r| r.status().is_success())
            } else {
                attrs.entry("status".to_string()).or_insert_with(|| json!("current"));
                http.post(format!("{KITSU_API}/edge/library-entries"))
                    .header("Authorization", format!("Bearer {token}"))
                    .header("Content-Type", "application/vnd.api+json")
                    .header("Accept", "application/vnd.api+json")
                    .json(&json!({
                        "data": {
                            "type": "libraryEntries",
                            "attributes": Value::Object(attrs),
                            "relationships": {
                                "user": { "data": { "id": uid, "type": "users" } },
                                media_kind: { "data": { "id": media_id, "type": media_kind } },
                            }
                        }
                    }))
                    .send()
                    .await
                    .is_ok_and(|r| r.status().is_success())
            }
        }
        "MANGAUPDATES" => {
            if is_anime {
                return false;
            }
            let Ok(sid) = media_id.parse::<u64>() else {
                return false;
            };
            let mut ok = true;
            if progress.is_some() || shelf_status.is_some() {
                let exists = http
                    .get(format!("{MANGAUPDATES_API}/lists/series/{sid}"))
                    .header("Authorization", format!("Bearer {token}"))
                    .send()
                    .await
                    .is_ok_and(|r| r.status().is_success());
                let mut entry = serde_json::Map::new();
                entry.insert("series".to_string(), json!({ "id": sid }));
                if let Some(p) = progress {
                    entry.insert("status".to_string(), json!({ "chapter": p }));
                }
                if let Some(lid) = shelf_status
                    .and_then(|s| map_shelf_to_native("MANGAUPDATES", s, kind))
                    .and_then(|s| s.parse::<i64>().ok())
                {
                    entry.insert("list_id".to_string(), json!(lid));
                } else if !exists {
                    entry.insert("list_id".to_string(), json!(0));
                }
                let path = if exists { "/lists/series/update" } else { "/lists/series" };
                ok = http
                    .post(format!("{MANGAUPDATES_API}{path}"))
                    .header("Authorization", format!("Bearer {token}"))
                    .json(&json!([Value::Object(entry)]))
                    .send()
                    .await
                    .is_ok_and(|r| r.status().is_success());
            }
            if let Some(sc) = score_100 {
                if sc > 0 {
                    let rating = ((sc as f64) / 10.0).clamp(1.0, 10.0);
                    let r_ok = http
                        .put(format!("{MANGAUPDATES_API}/series/{sid}/rating"))
                        .header("Authorization", format!("Bearer {token}"))
                        .json(&json!({ "rating": rating }))
                        .send()
                        .await
                        .is_ok_and(|r| r.status().is_success());
                    ok = ok && r_ok;
                }
            }
            ok
        }
        "SHIKIMORI" => {
            let Ok(sid) = media_id.parse::<u64>() else {
                return false;
            };
            let field = if is_anime { "animes" } else { "mangas" };
            let q = format!("query ($ids: String!) {{ currentUser {{ id }} {field}(ids: $ids, limit: 1) {{ userRate {{ id }} }} }}");
            let Ok(resp) = http
                .post("https://shikimori.one/api/graphql")
                .header("Authorization", format!("Bearer {token}"))
                .header("User-Agent", "ProjektManga/2.0")
                .json(&json!({ "query": q, "variables": { "ids": sid.to_string() } }))
                .send()
                .await
            else {
                return false;
            };
            let Ok(data) = resp.json::<Value>().await else {
                return false;
            };
            let Some(me_id) = data.pointer("/data/currentUser/id").and_then(|v| v.as_str()).and_then(|s| s.parse::<i64>().ok()) else {
                return false;
            };
            let existing_id = data
                .pointer(&format!("/data/{field}/0/userRate/id"))
                .and_then(|v| v.as_str().map(ToString::to_string).or_else(|| v.as_i64().map(|n| n.to_string())));
            let mut fields = serde_json::Map::new();
            if let Some(p) = progress {
                fields.insert(if is_anime { "episodes" } else { "chapters" }.to_string(), json!(p));
            }
            if let Some(sh) = shelf_status.and_then(|s| map_shelf_to_native("SHIKIMORI", s, kind)) {
                fields.insert("status".to_string(), json!(sh));
            }
            if let Some(sc) = score_100 {
                let s10 = ((sc as f64) / 10.0).round().clamp(0.0, 10.0) as i64;
                fields.insert("score".to_string(), json!(s10));
            }
            if let Some(rid) = existing_id {
                http.patch(format!("{SHIKIMORI_API}/v2/user_rates/{rid}"))
                    .header("Authorization", format!("Bearer {token}"))
                    .header("User-Agent", "ProjektManga/2.0")
                    .json(&json!({ "user_rate": Value::Object(fields) }))
                    .send()
                    .await
                    .is_ok_and(|r| r.status().is_success())
            } else {
                fields.insert("user_id".to_string(), json!(me_id));
                fields.insert("target_id".to_string(), json!(sid));
                fields.insert("target_type".to_string(), json!(if is_anime { "Anime" } else { "Manga" }));
                fields.entry("status".to_string()).or_insert_with(|| json!("watching"));
                http.post(format!("{SHIKIMORI_API}/v2/user_rates"))
                    .header("Authorization", format!("Bearer {token}"))
                    .header("User-Agent", "ProjektManga/2.0")
                    .json(&json!({ "user_rate": Value::Object(fields) }))
                    .send()
                    .await
                    .is_ok_and(|r| r.status().is_success())
            }
        }
        "BANGUMI" => {
            let Ok(sid) = media_id.parse::<u64>() else {
                return false;
            };
            let mut body = serde_json::Map::new();
            if let Some(p) = progress {
                body.insert("ep_status".to_string(), json!(p));
            }
            if let Some(t) = shelf_status
                .and_then(|s| map_shelf_to_native("BANGUMI", s, kind))
                .and_then(|s| s.parse::<i64>().ok())
            {
                body.insert("type".to_string(), json!(t));
            } else {
                body.insert("type".to_string(), json!(3)); // COLLECTION_DOING
            }
            if let Some(sc) = score_100 {
                let rate = ((sc as f64) / 10.0).round().clamp(0.0, 10.0) as i64;
                body.insert("rate".to_string(), json!(rate));
            }
            http.post(format!("{BANGUMI_API}/v0/users/-/collections/{sid}"))
                .header("Authorization", format!("Bearer {token}"))
                .header("User-Agent", "ProjektManga/2.0")
                .json(&Value::Object(body))
                .send()
                .await
                .is_ok_and(|r| r.status().is_success())
        }
        "KOMGA" => {
            if is_anime {
                return false;
            }
            let Some(p) = progress else {
                return true;
            };
            let Some((base_url, api_key)) = decode_self_hosted_cred(token) else {
                return false;
            };
            direct_http
                .put(format!("{base_url}/api/v2/series/{media_id}/read-progress/tachiyomi"))
                .header("X-API-Key", &api_key)
                .json(&json!({ "lastBookNumberSortRead": p }))
                .send()
                .await
                .is_ok_and(|r| r.status().is_success())
        }
        "KAVITA" => {
            if is_anime {
                return false;
            }
            let Some(p) = progress else {
                return true;
            };
            let Some((base_url, api_key)) = decode_self_hosted_cred(token) else {
                return false;
            };
            let Ok(jwt) = kavita_jwt(direct_http, &base_url, &api_key).await else {
                return false;
            };
            direct_http
                .post(format!("{base_url}/api/Tachiyomi/mark-chapter-until-as-read"))
                .header("Authorization", format!("Bearer {jwt}"))
                .query(&[("seriesId", media_id), ("chapterNumber", &p.to_string())])
                .send()
                .await
                .is_ok_and(|r| r.status().is_success())
        }
        _ => false,
    }
}

pub(super) fn apply_remote_progress_locally(
    db_path: &Path,
    user_id: &str,
    manga_id: &str,
    remote_progress: i64,
) {
    if remote_progress <= 0 {
        return;
    }
    let Ok(conn) = db::open_db(db_path) else {
        return;
    };
    let now = db::now_iso();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT id FROM chapters WHERE manga_id = ?1 AND chapter_number <= ?2",
    ) {
        if let Ok(rows) = stmt.query_map(params![manga_id, remote_progress as f64], |r| r.get::<_, String>(0)) {
            for cid in rows.flatten() {
                let _ = conn.execute(
                    "INSERT INTO user_chapter_state
                     (id, user_id, chapter_id, is_read, is_bookmark, last_page_read, last_position_sec, updated_at, edited_at)
                     VALUES (?1, ?2, ?3, 1, 0, 0, 0, ?4, ?4)
                     ON CONFLICT(user_id, chapter_id) DO UPDATE SET
                       is_read = 1, updated_at = excluded.updated_at, edited_at = excluded.edited_at
                     WHERE user_chapter_state.is_read = 0",
                    params![db::new_id(), user_id, &cid, &now],
                );
            }
        }
    };
}

/// Live `TrackerEntry[]` matching `apps/server/src/services/tracker.service.ts::getEntriesForManga`,
/// querying each linked tracker for live `shelf_status`, `progress`, and `score`.
#[allow(clippy::too_many_arguments)]
pub async fn list_manga_entries_live(
    http: &reqwest::Client,
    direct_http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    port: u16,
    user_id: &str,
    manga_id: &str,
) -> rusqlite::Result<Vec<Value>> {
    let accounts = list_connected(db_path, user_id)?;
    let links = list_manga_links(db_path, user_id, manga_id)?;
    let kind: String = db::open_db(db_path)
        .ok()
        .and_then(|c| {
            c.query_row(
                "SELECT COALESCE(kind, 'manga') FROM mangas WHERE id = ?1",
                params![manga_id],
                |r| r.get(0),
            )
            .ok()
        })
        .unwrap_or_else(|| "manga".to_string());
    let link_map: HashMap<String, Value> = links
        .into_iter()
        .filter_map(|l| {
            let t = l.get("tracker")?.as_str()?.to_string();
            Some((t, l))
        })
        .collect();

    let mut entries = Vec::new();
    for a in accounts {
        let Some(tracker) = a.get("tracker").and_then(|v| v.as_str()).map(ToString::to_string) else {
            continue;
        };
        let link = link_map.get(&tracker);
        let media_id = link
            .and_then(|l| l.get("tracker_media_id").and_then(|v| v.as_str()))
            .map(ToString::to_string);
        let (mut shelf_status, mut progress, mut score, mut err_msg) = (None, None, None, None);
        if let Some(ref mid) = media_id {
            match ensure_valid_access_token(http, db_path, data_dir, port, user_id, &tracker).await {
                Ok(tok) => match fetch_remote_entry(http, direct_http, &tracker, &tok, mid, &kind).await {
                    Ok(Some(remote)) => {
                        shelf_status = remote.shelf_status;
                        progress = remote.progress;
                        score = remote.score;
                    }
                    Ok(None) => {}
                    Err(e) => err_msg = Some(e),
                },
                Err(e) => err_msg = Some(e),
            }
        }
        entries.push(json!({
            "tracker": tracker,
            "label": tracker_label(&tracker),
            "linked": media_id.is_some(),
            "tracker_media_id": media_id,
            "shelf_status": shelf_status,
            "progress": progress,
            "score": score,
            "error": err_msg,
        }));
    }
    Ok(entries)
}

/// Two-way pull right after linking a title: if the remote tracker is ahead of local chapters,
/// marks local chapters `<= remote_progress` as read.
#[allow(clippy::too_many_arguments)]
pub async fn pull_progress_after_link(
    http: &reqwest::Client,
    direct_http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    port: u16,
    user_id: &str,
    manga_id: &str,
    tracker: &str,
    media_id: &str,
) {
    let kind: String = db::open_db(db_path)
        .ok()
        .and_then(|c| {
            c.query_row("SELECT COALESCE(kind, 'manga') FROM mangas WHERE id = ?1", params![manga_id], |r| r.get(0)).ok()
        })
        .unwrap_or_else(|| "manga".to_string());
    let Ok(tok) = ensure_valid_access_token(http, db_path, data_dir, port, user_id, tracker).await else {
        return;
    };
    if let Ok(Some(remote)) = fetch_remote_entry(http, direct_http, tracker, &tok, media_id, &kind).await {
        if let Some(p) = remote.progress.filter(|&p| p > 0) {
            apply_remote_progress_locally(db_path, user_id, manga_id, p);
        }
    }
}

/// Automatically pushes chapter progress to all linked trackers for `manga_id` when a user marks
/// a chapter read (non-blocking best-effort, matching Node `chapter.service.ts::pushProgressIfLinked`).
#[allow(clippy::too_many_arguments)]
pub async fn push_progress_for_manga(
    http: &reqwest::Client,
    direct_http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    port: u16,
    user_id: &str,
    manga_id: &str,
    progress: i64,
) {
    if progress <= 0 {
        return;
    }
    let db_p = db_path.to_path_buf();
    let uid = user_id.to_string();
    let mid = manga_id.to_string();
    let links = tokio::task::spawn_blocking(move || -> Vec<(String, String, String, String)> {
        let Ok(conn) = db::open_db(&db_p) else {
            return vec![];
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT tl.id, tl.tracker, tl.tracker_media_id, COALESCE(m.kind, 'manga')
             FROM tracker_links tl
             LEFT JOIN mangas m ON m.id = tl.manga_id
             WHERE tl.user_id = ?1 AND tl.manga_id = ?2 AND tl.sync_enabled = 1",
        ) else {
            return vec![];
        };
        stmt.query_map(params![&uid, &mid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .collect()
    })
    .await
    .unwrap_or_default();

    for (link_id, tracker, media_id, kind) in links {
        if let Ok(tok) = ensure_valid_access_token(http, db_path, data_dir, port, user_id, &tracker).await {
            if push_remote_update(http, direct_http, &tracker, &tok, &media_id, &kind, Some(progress), None, None).await {
                let db_p2 = db_path.to_path_buf();
                let now = db::now_iso();
                let _ = tokio::task::spawn_blocking(move || {
                    if let Ok(conn) = db::open_db(&db_p2) {
                        let _ = conn.execute(
                            "UPDATE tracker_links SET last_synced_at = ?1, updated_at = ?1 WHERE id = ?2",
                            params![&now, &link_id],
                        );
                    }
                })
                .await;
            }
        }
    };
}

/// Automatically pushes shelf status and/or score changes to all linked trackers for `manga_id`
/// (matching Node `library.service.ts::pushStatusIfLinked` / `pushScoreIfLinked`).
#[allow(clippy::too_many_arguments)]
pub async fn push_library_state_for_manga(
    http: &reqwest::Client,
    direct_http: &reqwest::Client,
    db_path: &Path,
    data_dir: &Path,
    port: u16,
    user_id: &str,
    manga_id: &str,
    shelf_status: Option<String>,
    score_100: Option<i64>,
) {
    if shelf_status.is_none() && score_100.is_none() {
        return;
    }
    let db_p = db_path.to_path_buf();
    let uid = user_id.to_string();
    let mid = manga_id.to_string();
    let links = tokio::task::spawn_blocking(move || -> Vec<(String, String, String, String)> {
        let Ok(conn) = db::open_db(&db_p) else {
            return vec![];
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT tl.id, tl.tracker, tl.tracker_media_id, COALESCE(m.kind, 'manga')
             FROM tracker_links tl
             LEFT JOIN mangas m ON m.id = tl.manga_id
             WHERE tl.user_id = ?1 AND tl.manga_id = ?2 AND tl.sync_enabled = 1",
        ) else {
            return vec![];
        };
        stmt.query_map(params![&uid, &mid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .collect()
    })
    .await
    .unwrap_or_default();

    for (link_id, tracker, media_id, kind) in links {
        if let Ok(tok) = ensure_valid_access_token(http, db_path, data_dir, port, user_id, &tracker).await {
            if push_remote_update(
                http,
                direct_http,
                &tracker,
                &tok,
                &media_id,
                &kind,
                None,
                shelf_status.as_deref(),
                score_100,
            )
            .await
            {
                let db_p2 = db_path.to_path_buf();
                let now = db::now_iso();
                let _ = tokio::task::spawn_blocking(move || {
                    if let Ok(conn) = db::open_db(&db_p2) {
                        let _ = conn.execute(
                            "UPDATE tracker_links SET last_synced_at = ?1, updated_at = ?1 WHERE id = ?2",
                            params![&now, &link_id],
                        );
                    }
                })
                .await;
            }
        }
    };
}

