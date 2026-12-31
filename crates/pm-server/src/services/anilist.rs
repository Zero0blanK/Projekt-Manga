//! Native Rust AniList GraphQL enrichment client (metadata, search, and relations) with TTL cache.
//!
//! Matches `apps/server/src/services/animeMetadata.service.ts` response contracts (`AnimeMetadata`,
//! `TitleRelations`, `TitleRelation`, `TitleCharacter`) verbatim.

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

const ANILIST_ENDPOINT: &str = "https://graphql.anilist.co";
const CACHE_TTL: Duration = Duration::from_secs(30 * 60);
const SEASON_CHAIN_HOPS: usize = 6;
const SEASON_CHAIN_MAX: usize = 24;

const MEDIA_FIELDS: &str = r#"
  id
  idMal
  siteUrl
  title { romaji english native }
  synonyms
  format
  status
  season
  seasonYear
  startDate { year }
  episodes
  chapters
  volumes
  duration
  averageScore
  countryOfOrigin
  isAdult
  bannerImage
  coverImage { extraLarge large }
  genres
  description(asHtml: false)
  studios { edges { isMain node { name } } }
  staff(perPage: 12, sort: [RELEVANCE, ID]) { edges { role node { name { full } } } }
  trailer { id site }
  nextAiringEpisode { episode airingAt }
"#;

const RELATION_NODE_FIELDS: &str = r#"
  id
  type
  format
  isAdult
  title { romaji english }
  coverImage { large }
  startDate { year }
  episodes
  averageScore
"#;

#[derive(Clone)]
pub struct AniListClient {
    http: reqwest::Client,
    cache: Arc<Mutex<HashMap<String, (Instant, Value)>>>,
}

impl AniListClient {
    pub fn new(http: reqwest::Client) -> Self {
        Self {
            http,
            cache: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    async fn query_cached(&self, key: &str, query: &str, variables: Value) -> Option<Value> {
        {
            let guard = self.cache.lock().await;
            if let Some((at, val)) = guard.get(key) {
                if at.elapsed() < CACHE_TTL {
                    return Some(val.clone());
                }
            }
        }
        let resp = self
            .http
            .post(ANILIST_ENDPOINT)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json")
            .json(&json!({ "query": query, "variables": variables }))
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let body: Value = resp.json().await.ok()?;
        let data = body.get("data")?.clone();
        const MAX_CACHE_ENTRIES: usize = 500;
        let mut guard = self.cache.lock().await;
        guard.retain(|_, (at, _)| at.elapsed() < CACHE_TTL);
        if guard.len() >= MAX_CACHE_ENTRIES {
            let mut by_age: Vec<(String, Instant)> =
                guard.iter().map(|(k, (at, _))| (k.clone(), *at)).collect();
            by_age.sort_by_key(|(_, at)| *at);
            let remove_n = guard.len() - MAX_CACHE_ENTRIES + 1;
            for (k, _) in by_age.into_iter().take(remove_n) {
                guard.remove(&k);
            }
        }
        guard.insert(key.to_string(), (Instant::now(), data.clone()));
        Some(data)
    }

    pub async fn fetch_metadata(
        &self,
        title: &str,
        kind: &str,
        anilist_id: Option<i64>,
    ) -> Option<Value> {
        self.fetch_metadata_with_mal(title, kind, anilist_id, None).await
    }

    pub async fn fetch_metadata_with_mal(
        &self,
        title: &str,
        kind: &str,
        anilist_id: Option<i64>,
        mal_id: Option<i64>,
    ) -> Option<Value> {
        let media_type = if kind == "anime" { "ANIME" } else { "MANGA" };
        if let Some(id) = anilist_id {
            if id <= 0 {
                return None;
            }
            let query = format!("query ($id: Int) {{ Media(id: $id) {{ {MEDIA_FIELDS} }} }}");
            let data = self
                .query_cached(&format!("id:{id}"), &query, json!({ "id": id }))
                .await?;
            return data.get("Media").map(|m| map_media(m, media_type));
        }
        if let Some(mid) = mal_id.filter(|&m| m > 0) {
            let query = format!(
                "query ($idMal: Int, $type: MediaType) {{ Media(idMal: $idMal, type: $type) {{ {MEDIA_FIELDS} }} }}"
            );
            if let Some(data) = self
                .query_cached(
                    &format!("mal:{media_type}:{mid}"),
                    &query,
                    json!({ "idMal": mid, "type": media_type }),
                )
                .await
            {
                if let Some(m) = data.get("Media").filter(|v| v.is_object()) {
                    return Some(map_media(m, media_type));
                }
            }
        }

        let cleaned = clean_search_title(title);
        if cleaned.is_empty() {
            return None;
        }
        let candidates = self.search_raw_candidates(&cleaned, media_type).await;
        if let Some(best) = pick_confident_match(&cleaned, &candidates, media_type) {
            return Some(map_media(best, media_type));
        }
        // Retry with season suffix stripped if first pass had no confident match.
        let stripped = strip_season_suffix(&cleaned);
        if !stripped.is_empty() && stripped != cleaned {
            let fallback_cands = self.search_raw_candidates(&stripped, media_type).await;
            if let Some(best) = pick_confident_match(&stripped, &fallback_cands, media_type) {
                return Some(map_media(best, media_type));
            }
        }

        // Fallback to MangaUpdates (manga) or Kitsu (anime) matching titleMetadataFallback.service.ts.
        if media_type == "MANGA" {
            self.fetch_mangaupdates_fallback(&cleaned).await
        } else {
            self.fetch_kitsu_fallback(&cleaned).await
        }
    }

    async fn search_raw_candidates(&self, cleaned: &str, media_type: &str) -> Vec<Value> {
        let query = format!(
            "query ($search: String, $type: MediaType) {{ Page(page: 1, perPage: 8) {{ media(search: $search, type: $type, sort: [SEARCH_MATCH, POPULARITY_DESC]) {{ {MEDIA_FIELDS} }} }} }}"
        );
        let key = format!("cands:{media_type}:{}", cleaned.to_lowercase());
        let Some(data) = self
            .query_cached(&key, &query, json!({ "search": cleaned, "type": media_type }))
            .await
        else {
            return vec![];
        };
        data.pointer("/Page/media")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default()
    }

    async fn fetch_mangaupdates_fallback(&self, title: &str) -> Option<Value> {
        let resp = self
            .http
            .post("https://api.mangaupdates.com/v1/series/search")
            .json(&json!({ "search": title, "stype": "title", "perpage": 5 }))
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let data: Value = resp.json().await.ok()?;
        let rec = data
            .get("results")
            .and_then(|v| v.as_array())?
            .first()?
            .get("record")?;
        let found_title = rec.get("title").and_then(|v| v.as_str())?;
        if token_overlap(title, found_title) < 0.5 {
            return None;
        }
        let desc = rec
            .get("description")
            .and_then(|v| v.as_str())
            .map(clean_html_description)
            .filter(|s| !s.is_empty());
        Some(json!({
            "anilistId": 0,
            "malId": Value::Null,
            "siteUrl": rec.get("url").and_then(|v| v.as_str()),
            "titleEnglish": found_title,
            "titleRomaji": found_title,
            "titleNative": Value::Null,
            "synonyms": [],
            "format": rec.get("type").and_then(|v| v.as_str()),
            "status": Value::Null,
            "season": Value::Null,
            "seasonYear": rec.get("year").and_then(|v| v.as_str()).and_then(|s| s.parse::<i64>().ok()),
            "startYear": rec.get("year").and_then(|v| v.as_str()).and_then(|s| s.parse::<i64>().ok()),
            "episodes": Value::Null,
            "chapters": Value::Null,
            "volumes": Value::Null,
            "duration": Value::Null,
            "averageScore": rec.get("bayesian_rating").and_then(|v| v.as_f64()).map(|r| (r * 10.0).round() as i64),
            "countryOfOrigin": Value::Null,
            "isAdult": false,
            "bannerImage": Value::Null,
            "coverImage": rec.pointer("/image/url/original").or_else(|| rec.pointer("/image/url/thumb")).and_then(|v| v.as_str()),
            "genres": rec.get("genres").and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|g| g.get("genre").and_then(|s| s.as_str())).collect::<Vec<_>>()).unwrap_or_default(),
            "description": desc,
            "studios": [],
            "staff": [],
            "trailer": Value::Null,
            "nextAiringEpisode": Value::Null,
            "metadataSource": "mangaupdates",
        }))
    }

    async fn fetch_kitsu_fallback(&self, title: &str) -> Option<Value> {
        let resp = self
            .http
            .get("https://kitsu.io/api/edge/anime")
            .query(&[("filter[text]", title), ("page[limit]", "5")])
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let data: Value = resp.json().await.ok()?;
        let item = data.get("data").and_then(|v| v.as_array())?.first()?;
        let attrs = item.get("attributes")?;
        let found_title = attrs
            .pointer("/titles/en")
            .or_else(|| attrs.get("canonicalTitle"))
            .and_then(|v| v.as_str())?;
        if token_overlap(title, found_title) < 0.5 {
            return None;
        }
        let desc = attrs
            .get("synopsis")
            .and_then(|v| v.as_str())
            .map(clean_html_description)
            .filter(|s| !s.is_empty());
        Some(json!({
            "anilistId": 0,
            "malId": Value::Null,
            "siteUrl": attrs.get("slug").and_then(|v| v.as_str()).map(|s| format!("https://kitsu.io/anime/{s}")),
            "titleEnglish": attrs.pointer("/titles/en").and_then(|v| v.as_str()),
            "titleRomaji": attrs.get("canonicalTitle").and_then(|v| v.as_str()),
            "titleNative": attrs.pointer("/titles/ja_jp").and_then(|v| v.as_str()),
            "synonyms": [],
            "format": attrs.get("subtype").and_then(|v| v.as_str()),
            "status": attrs.get("status").and_then(|v| v.as_str()),
            "season": Value::Null,
            "seasonYear": attrs.get("startDate").and_then(|v| v.as_str()).and_then(|s| s.get(..4)).and_then(|y| y.parse::<i64>().ok()),
            "startYear": attrs.get("startDate").and_then(|v| v.as_str()).and_then(|s| s.get(..4)).and_then(|y| y.parse::<i64>().ok()),
            "episodes": attrs.get("episodeCount").and_then(|v| v.as_i64()),
            "duration": attrs.get("episodeLength").and_then(|v| v.as_i64()),
            "averageScore": attrs.get("averageRating").and_then(|v| v.as_str()).and_then(|s| s.parse::<f64>().ok()).map(|r| r.round() as i64),
            "isAdult": attrs.get("nsfw").and_then(|v| v.as_bool()).unwrap_or(false),
            "bannerImage": attrs.pointer("/coverImage/large").and_then(|v| v.as_str()),
            "coverImage": attrs.pointer("/posterImage/large").or_else(|| attrs.pointer("/posterImage/medium")).and_then(|v| v.as_str()),
            "genres": [],
            "description": desc,
            "studios": [],
            "trailer": Value::Null,
            "nextAiringEpisode": Value::Null,
            "metadataSource": "kitsu",
        }))
    }

    /// Cache-only lookup for an anime's `nextAiringEpisode.airingAt` (Unix seconds),
    /// matching Node's `peekTitleMetadata` so `/api/library/release-estimates` never blocks on network.
    pub async fn peek_next_airing_at(
        &self,
        title: &str,
        anilist_id: Option<i64>,
        mal_id: Option<i64>,
    ) -> Option<i64> {
        let guard = self.cache.lock().await;
        let check_media = |val: &Value| -> Option<i64> {
            val.pointer("/Media/nextAiringEpisode/airingAt")
                .and_then(|v| v.as_i64())
        };
        if let Some(id) = anilist_id.filter(|&x| x > 0) {
            if let Some((at, val)) = guard.get(&format!("id:{id}")) {
                if at.elapsed() < CACHE_TTL {
                    return check_media(val);
                }
            }
        }
        if let Some(mid) = mal_id.filter(|&x| x > 0) {
            if let Some((at, val)) = guard.get(&format!("mal:ANIME:{mid}")) {
                if at.elapsed() < CACHE_TTL {
                    return check_media(val);
                }
            }
        }
        let cleaned = clean_search_title(title);
        if cleaned.is_empty() {
            return None;
        }
        if let Some((at, val)) = guard.get(&format!("cands:ANIME:{}", cleaned.to_lowercase())) {
            if at.elapsed() < CACHE_TTL {
                if let Some(arr) = val.pointer("/Page/media").and_then(|v| v.as_array()) {
                    if let Some(best) = pick_confident_match(&cleaned, arr, "ANIME") {
                        return best
                            .pointer("/nextAiringEpisode/airingAt")
                            .and_then(|v| v.as_i64());
                    }
                }
            }
        }
        None
    }

    pub async fn search_metadata(&self, title: &str, kind: &str) -> Vec<Value> {
        let media_type = if kind == "anime" { "ANIME" } else { "MANGA" };
        let query = format!(
            "query ($search: String, $type: MediaType) {{ Page(page: 1, perPage: 10) {{ media(search: $search, type: $type, sort: [SEARCH_MATCH, POPULARITY_DESC]) {{ {MEDIA_FIELDS} }} }} }}"
        );
        for candidate in crate::trackers::anilist_search_fallbacks(title) {
            let key = format!("search:{media_type}:{}", candidate.to_lowercase());
            if let Some(data) = self
                .query_cached(
                    &key,
                    &query,
                    json!({ "search": candidate, "type": media_type }),
                )
                .await
            {
                let items: Vec<Value> = data
                    .pointer("/Page/media")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().map(|m| map_media(m, media_type)).collect())
                    .unwrap_or_default();
                if !items.is_empty() {
                    return items;
                }
            }
        }
        vec![]
    }

    pub async fn fetch_relations(&self, anilist_id: i64) -> Option<Value> {
        let cache_key = format!("relations_v2:{anilist_id}");
        {
            let guard = self.cache.lock().await;
            if let Some((at, val)) = guard.get(&cache_key) {
                if at.elapsed() < CACHE_TTL {
                    return Some(val.clone());
                }
            }
        }

        let query = format!(
            r#"
            query ($id: Int) {{
              Media(id: $id) {{
                {RELATION_NODE_FIELDS}
                relations {{ edges {{ relationType(version: 2) node {{ {RELATION_NODE_FIELDS} }} }} }}
                recommendations(perPage: 10, sort: [RATING_DESC]) {{ nodes {{ mediaRecommendation {{ {RELATION_NODE_FIELDS} }} }} }}
                characters(perPage: 12, sort: [ROLE, RELEVANCE, ID]) {{ edges {{ role node {{ id name {{ full }} image {{ medium }} }} }} }}
              }}
            }}
            "#
        );

        let data = self
            .query_cached(
                &format!("rel_raw:{anilist_id}"),
                &query,
                json!({ "id": anilist_id }),
            )
            .await?;
        let media = data.get("Media")?;
        if media.get("id").and_then(|v| v.as_i64()).is_none() {
            return None;
        }
        let media_type = media
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let (mut seasons, related, recommendations, characters) = map_relations(media);

        // Extend prequel/sequel season chain up to SEASON_CHAIN_HOPS.
        if !seasons.is_empty() && !media_type.is_empty() {
            let mut known: HashSet<i64> = seasons
                .iter()
                .filter_map(|e| e.get("anilistId").and_then(|v| v.as_i64()))
                .collect();
            let mut frontier: Vec<i64> = seasons
                .iter()
                .filter(|e| e.get("current").and_then(|v| v.as_bool()) != Some(true))
                .filter_map(|e| e.get("anilistId").and_then(|v| v.as_i64()))
                .collect();

            let chain_query = format!(
                r#"
                query ($ids: [Int]) {{
                  Page(perPage: 50) {{
                    media(id_in: $ids) {{
                      id
                      relations {{ edges {{ relationType(version: 2) node {{ {RELATION_NODE_FIELDS} }} }} }}
                    }}
                  }}
                }}
                "#
            );

            for _ in 0..SEASON_CHAIN_HOPS {
                if frontier.is_empty() || known.len() >= SEASON_CHAIN_MAX {
                    break;
                }
                let fkey = format!("chain:{:?}", frontier);
                let Some(cdata) = self
                    .query_cached(&fkey, &chain_query, json!({ "ids": frontier }))
                    .await
                else {
                    break;
                };
                let mut next = Vec::new();
                if let Some(arr) = cdata.pointer("/Page/media").and_then(|v| v.as_array()) {
                    for m in arr {
                        if let Some(edges) = m.pointer("/relations/edges").and_then(|v| v.as_array()) {
                            for edge in edges {
                                let rel = edge
                                    .get("relationType")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("");
                                if rel != "PREQUEL" && rel != "SEQUEL" {
                                    continue;
                                }
                                let Some(node) = edge.get("node") else {
                                    continue;
                                };
                                if node.get("type").and_then(|v| v.as_str()) != Some(media_type.as_str()) {
                                    continue;
                                }
                                let Some(entry) = map_relation_node(node, Some(rel)) else {
                                    continue;
                                };
                                let Some(eid) = entry.get("anilistId").and_then(|v| v.as_i64()) else {
                                    continue;
                                };
                                if known.contains(&eid) || known.len() >= SEASON_CHAIN_MAX {
                                    continue;
                                }
                                known.insert(eid);
                                seasons.push(entry);
                                next.push(eid);
                            }
                        }
                    }
                }
                frontier = next;
            }

            seasons.sort_by_key(|e| {
                e.get("startYear")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(i64::MAX)
            });
        }

        let result = json!({
            "seasons": seasons,
            "related": related,
            "recommendations": recommendations,
            "characters": characters,
        });
        self.cache
            .lock()
            .await
            .insert(cache_key, (Instant::now(), result.clone()));
        Some(result)
    }
}

fn map_relation_node(node: &Value, relation: Option<&str>) -> Option<Value> {
    let id = node.get("id")?.as_i64()?;
    if node.get("isAdult").and_then(|v| v.as_bool()) == Some(true) {
        return None;
    }
    let kind_type = node.get("type").and_then(|v| v.as_str())?;
    if kind_type != "ANIME" && kind_type != "MANGA" {
        return None;
    }
    let title = node
        .pointer("/title/english")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            node.pointer("/title/romaji")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })?;
    Some(json!({
        "anilistId": id,
        "title": title,
        "coverImage": node.pointer("/coverImage/large").cloned().unwrap_or(Value::Null),
        "format": node.get("format").cloned().unwrap_or(Value::Null),
        "type": kind_type,
        "startYear": node.pointer("/startDate/year").cloned().unwrap_or(Value::Null),
        "episodes": node.get("episodes").cloned().unwrap_or(Value::Null),
        "averageScore": node.get("averageScore").cloned().unwrap_or(Value::Null),
        "relation": relation.map(|r| Value::String(r.to_string())).unwrap_or(Value::Null),
    }))
}

fn map_relations(media: &Value) -> (Vec<Value>, Vec<Value>, Vec<Value>, Vec<Value>) {
    let media_id = media.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
    let media_type = media.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let mut seasons: Vec<Value> = Vec::new();
    if let Some(mut self_entry) = map_relation_node(media, None) {
        if let Some(obj) = self_entry.as_object_mut() {
            obj.insert("current".to_string(), Value::Bool(true));
        }
        seasons.push(self_entry);
    }

    let mut related: Vec<Value> = Vec::new();
    if let Some(edges) = media.pointer("/relations/edges").and_then(|v| v.as_array()) {
        for edge in edges {
            let Some(rel_type) = edge.get("relationType").and_then(|v| v.as_str()) else {
                continue;
            };
            if rel_type == "CHARACTER" {
                continue;
            }
            let Some(node) = edge.get("node") else {
                continue;
            };
            let Some(entry) = map_relation_node(node, Some(rel_type)) else {
                continue;
            };
            let entry_type = entry.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if (rel_type == "PREQUEL" || rel_type == "SEQUEL") && entry_type == media_type {
                seasons.push(entry);
            } else {
                related.push(entry);
            }
        }
    }

    seasons.sort_by_key(|entry| {
        let rank = if entry.get("current").and_then(|v| v.as_bool()) == Some(true) {
            1
        } else if entry.get("relation").and_then(|v| v.as_str()) == Some("PREQUEL") {
            0
        } else {
            2
        };
        let year = entry.get("startYear").and_then(|v| v.as_i64()).unwrap_or(0);
        (rank, year)
    });
    if seasons.len() <= 1 {
        seasons.clear();
    }

    let mut seen: HashSet<i64> = HashSet::new();
    seen.insert(media_id);
    for r in &related {
        if let Some(id) = r.get("anilistId").and_then(|v| v.as_i64()) {
            seen.insert(id);
        }
    }
    let mut recommendations: Vec<Value> = Vec::new();
    if let Some(nodes) = media.pointer("/recommendations/nodes").and_then(|v| v.as_array()) {
        for n in nodes {
            let Some(rec) = n.get("mediaRecommendation") else {
                continue;
            };
            let Some(entry) = map_relation_node(rec, None) else {
                continue;
            };
            let Some(eid) = entry.get("anilistId").and_then(|v| v.as_i64()) else {
                continue;
            };
            if seen.insert(eid) {
                recommendations.push(entry);
            }
        }
    }

    let mut characters: Vec<Value> = Vec::new();
    if let Some(edges) = media.pointer("/characters/edges").and_then(|v| v.as_array()) {
        for edge in edges {
            let role = edge.get("role").and_then(|v| v.as_str()).unwrap_or("");
            if role != "MAIN" && role != "SUPPORTING" && role != "BACKGROUND" {
                continue;
            }
            let Some(node) = edge.get("node") else {
                continue;
            };
            let Some(cid) = node.get("id").and_then(|v| v.as_i64()) else {
                continue;
            };
            let Some(name) = node
                .pointer("/name/full")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            characters.push(json!({
                "anilistId": cid,
                "name": name,
                "image": node.pointer("/image/medium").cloned().unwrap_or(Value::Null),
                "role": role,
            }));
        }
    }

    (seasons, related, recommendations, characters)
}

fn map_media(m: &Value, media_type: &str) -> Value {
    let edges = m
        .pointer("/studios/edges")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut main_studios: Vec<String> = Vec::new();
    let mut all_studios: Vec<String> = Vec::new();
    for edge in &edges {
        if let Some(name) = edge
            .pointer("/node/name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let s = name.to_string();
            if !all_studios.contains(&s) {
                all_studios.push(s.clone());
            }
            if edge.get("isMain").and_then(|v| v.as_bool()) == Some(true)
                && !main_studios.contains(&s)
            {
                main_studios.push(s);
            }
        }
    }
    let mut studios = if !main_studios.is_empty() {
        main_studios
    } else {
        all_studios
    };
    studios.truncate(6);

    let cover = m
        .pointer("/coverImage/extraLarge")
        .or_else(|| m.pointer("/coverImage/large"))
        .cloned()
        .unwrap_or(Value::Null);

    let mut obj = json!({
        "anilistId": m.get("id"),
        "malId": m.get("idMal").cloned().unwrap_or(Value::Null),
        "siteUrl": m.get("siteUrl").cloned().unwrap_or(Value::Null),
        "titleEnglish": m.pointer("/title/english").cloned().unwrap_or(Value::Null),
        "titleRomaji": m.pointer("/title/romaji").cloned().unwrap_or(Value::Null),
        "titleNative": m.pointer("/title/native").cloned().unwrap_or(Value::Null),
        "synonyms": m.get("synonyms").cloned().unwrap_or_else(|| json!([])),
        "format": m.get("format").cloned().unwrap_or(Value::Null),
        "status": m.get("status").cloned().unwrap_or(Value::Null),
        "season": m.get("season").cloned().unwrap_or(Value::Null),
        "seasonYear": m.get("seasonYear").cloned().unwrap_or(Value::Null),
        "startYear": m.pointer("/startDate/year").cloned().unwrap_or(Value::Null),
        "episodes": m.get("episodes").cloned().unwrap_or(Value::Null),
        "duration": m.get("duration").cloned().unwrap_or(Value::Null),
        "averageScore": m.get("averageScore").cloned().unwrap_or(Value::Null),
        "isAdult": m.get("isAdult").cloned().unwrap_or(Value::Null),
        "bannerImage": m.get("bannerImage").cloned().unwrap_or(Value::Null),
        "coverImage": cover,
        "genres": m.get("genres").cloned().unwrap_or_else(|| json!([])),
        "description": m
            .get("description")
            .and_then(|v| v.as_str())
            .map(clean_html_description)
            .filter(|s| !s.is_empty())
            .map(Value::String)
            .unwrap_or(Value::Null),
        "studios": studios,
        "trailer": m.get("trailer").cloned().unwrap_or(Value::Null),
        "nextAiringEpisode": m.get("nextAiringEpisode").cloned().unwrap_or(Value::Null),
    });

    if media_type == "MANGA" {
        let mut staff: Vec<Value> = Vec::new();
        let mut seen_staff: HashSet<String> = HashSet::new();
        if let Some(sedges) = m.pointer("/staff/edges").and_then(|v| v.as_array()) {
            for edge in sedges {
                let Some(name) = edge
                    .pointer("/node/name/full")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let role = edge
                    .get("role")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                let key = format!("{}:{}", name.to_lowercase(), role.to_lowercase());
                if seen_staff.insert(key) {
                    staff.push(json!({ "name": name, "role": role }));
                    if staff.len() >= 6 {
                        break;
                    }
                }
            }
        }
        if let Some(map) = obj.as_object_mut() {
            map.insert(
                "chapters".to_string(),
                m.get("chapters").cloned().unwrap_or(Value::Null),
            );
            map.insert(
                "volumes".to_string(),
                m.get("volumes").cloned().unwrap_or(Value::Null),
            );
            map.insert(
                "countryOfOrigin".to_string(),
                m.get("countryOfOrigin").cloned().unwrap_or(Value::Null),
            );
            map.insert("staff".to_string(), Value::Array(staff));
        }
    }

    obj
}

pub fn clean_search_title(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut depth_sq = 0usize;
    let mut depth_paren = 0usize;
    for ch in raw.chars() {
        match ch {
            '[' => depth_sq += 1,
            ']' if depth_sq > 0 => depth_sq -= 1,
            '(' => depth_paren += 1,
            ')' if depth_paren > 0 => depth_paren -= 1,
            _ if depth_sq == 0 && depth_paren == 0 => out.push(ch),
            _ => {}
        }
    }
    let cleaned: String = out
        .split_whitespace()
        .filter(|tok| {
            let lower = tok.to_ascii_lowercase();
            !matches!(
                lower.as_str(),
                "dub" | "sub" | "uncensored" | "1080p" | "720p" | "480p" | "4k" | "raw" | "official"
            )
        })
        .collect::<Vec<_>>()
        .join(" ");
    if cleaned.trim().is_empty() {
        raw.trim().to_string()
    } else {
        cleaned
    }
}

fn strip_season_suffix(title: &str) -> String {
    let lower = title.to_ascii_lowercase();
    for needle in [
        " season ",
        " part ",
        " cour ",
        " 2nd season",
        " 3rd season",
        " 4th season",
        " final season",
    ] {
        if let Some(idx) = lower.find(needle) {
            let prefix = title[..idx].trim();
            if prefix.len() >= 3 {
                return prefix.to_string();
            }
        }
    }
    title.to_string()
}

pub fn clean_html_description(raw: &str) -> String {
    let with_breaks = raw
        .replace("<br>", "\n")
        .replace("<br/>", "\n")
        .replace("<br />", "\n")
        .replace("</p>", "\n");
    let mut out = String::with_capacity(with_breaks.len());
    let mut in_tag = false;
    for ch in with_breaks.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.replace("&quot;", "\"")
        .replace("&#039;", "'")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .trim()
        .to_string()
}

fn tokenize_title(s: &str) -> HashSet<String> {
    s.to_ascii_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(ToString::to_string)
        .collect()
}

fn token_overlap(a: &str, b: &str) -> f64 {
    let ta = tokenize_title(a);
    let tb = tokenize_title(b);
    if ta.is_empty() || tb.is_empty() {
        return 0.0;
    }
    let common = ta.intersection(&tb).count() as f64;
    common / (ta.len().min(tb.len()) as f64)
}

fn pick_confident_match<'a>(query: &str, candidates: &'a [Value], media_type: &str) -> Option<&'a Value> {
    let mut best: Option<(f64, &'a Value)> = None;
    for cand in candidates {
        let fmt = cand.get("format").and_then(|v| v.as_str()).unwrap_or("");
        if media_type == "MANGA" && fmt == "NOVEL" {
            continue;
        }
        if media_type == "ANIME" && fmt == "MUSIC" {
            continue;
        }
        let mut names: Vec<&str> = Vec::new();
        for ptr in ["/title/english", "/title/romaji", "/title/native"] {
            if let Some(s) = cand.pointer(ptr).and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                names.push(s);
            }
        }
        if let Some(syns) = cand.get("synonyms").and_then(|v| v.as_array()) {
            for s in syns.iter().filter_map(|v| v.as_str()) {
                names.push(s);
            }
        }
        let score = names
            .iter()
            .map(|n| token_overlap(query, n))
            .fold(0.0_f64, f64::max);
        if score >= 0.45 && best.is_none_or(|(bs, _)| score > bs) {
            best = Some((score, cand));
        }
    }
    best.map(|(_, c)| c)
}
