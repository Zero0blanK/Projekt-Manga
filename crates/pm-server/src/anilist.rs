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

        let query = format!(
            "query ($search: String, $type: MediaType) {{ Media(search: $search, type: $type, sort: [SEARCH_MATCH, POPULARITY_DESC]) {{ {MEDIA_FIELDS} }} }}"
        );
        let key = format!("title:{media_type}:{}", title.trim().to_lowercase());
        let data = self
            .query_cached(
                &key,
                &query,
                json!({ "search": title.trim(), "type": media_type }),
            )
            .await?;
        data.get("Media").map(|m| map_media(m, media_type))
    }

    pub async fn search_metadata(&self, title: &str, kind: &str) -> Vec<Value> {
        let media_type = if kind == "anime" { "ANIME" } else { "MANGA" };
        let query = format!(
            "query ($search: String, $type: MediaType) {{ Page(page: 1, perPage: 10) {{ media(search: $search, type: $type, sort: [SEARCH_MATCH, POPULARITY_DESC]) {{ {MEDIA_FIELDS} }} }} }}"
        );
        let key = format!("search:{media_type}:{}", title.trim().to_lowercase());
        let Some(data) = self
            .query_cached(
                &key,
                &query,
                json!({ "search": title.trim(), "type": media_type }),
            )
            .await
        else {
            return vec![];
        };
        data.pointer("/Page/media")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().map(|m| map_media(m, media_type)).collect())
            .unwrap_or_default()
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
        "description": m.get("description").cloned().unwrap_or(Value::Null),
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
