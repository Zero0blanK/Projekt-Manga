//! Native Rust extension repository index fetcher and SHA-256 verified bundle installer.

use crate::db;
use crate::sandbox_pool::SandboxPool;
use crate::ssrf::validate_public_http_url;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

fn hex_sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

#[derive(Debug, Clone)]
pub struct FetchedRepoIndex {
    pub resolved_url: String,
    pub format: String, // "projekt" | "mihon" | "aniyomi"
    pub name: Option<String>,
    pub badge_label: Option<String>,
    pub description: Option<String>,
    pub website: Option<String>,
    pub sources: Vec<Value>,
    pub apks: Vec<Value>,
}

/// Normalizes common user-pasted repository URLs:
/// - Unwraps `tachiyomi://`, `mihon://`, `aniyomi://` `?url=...` deep links
/// - Converts `github.com/<owner>/<repo>/(raw|blob)/<ref>/<path>` into `raw.githubusercontent.com`
pub fn normalize_repo_url(raw: &str) -> String {
    let mut trimmed = raw.trim().to_string();
    for scheme in ["tachiyomi://", "mihon://", "aniyomi://"] {
        if trimmed.len() > scheme.len() && trimmed[..scheme.len()].eq_ignore_ascii_case(scheme) {
            if let Ok(parsed) = url::Url::parse(&trimmed) {
                if let Some((_, inner)) = parsed
                    .query_pairs()
                    .find(|(k, _)| k.eq_ignore_ascii_case("url"))
                {
                    trimmed = inner.trim().to_string();
                }
            }
            break;
        }
    }
    if let Ok(parsed) = url::Url::parse(&trimmed) {
        if parsed
            .host_str()
            .is_some_and(|h| h.eq_ignore_ascii_case("github.com"))
        {
            let segs: Vec<&str> = parsed
                .path_segments()
                .map(|s| s.filter(|p| !p.is_empty()).collect())
                .unwrap_or_default();
            if segs.len() >= 5
                && (segs[2].eq_ignore_ascii_case("raw") || segs[2].eq_ignore_ascii_case("blob"))
            {
                let rest = segs[3..].join("/");
                return format!(
                    "https://raw.githubusercontent.com/{}/{}/{}",
                    segs[0], segs[1], rest
                );
            }
        }
    }
    trimmed
}

/// Candidate JSON index URLs to try for a repository URL.
/// When the user pastes an `index.pb` protobuf index URL (e.g. Keiyoushi's `.../index.pb`),
/// tries sibling `index.min.json` and `index.json` automatically.
pub fn repo_index_candidates(raw: &str) -> Vec<String> {
    let normalized = normalize_repo_url(raw);
    if normalized.len() > 9
        && normalized[normalized.len() - 9..].eq_ignore_ascii_case("/index.pb")
    {
        let base = &normalized[..normalized.len() - 9];
        return vec![
            format!("{base}/index.min.json"),
            format!("{base}/index.json"),
        ];
    }
    vec![normalized]
}

pub enum AddRepoError {
    Duplicate(String),
    Invalid(String),
    Upstream(String),
}

/// Derives a display author/publisher name from a repository URL (owner segment on common
/// code hosts / Pages / jsDelivr, or the site hostname), never appending the repo path.
pub fn repository_name_from_url(raw_url: &str) -> String {
    let Ok(parsed) = url::Url::parse(raw_url) else {
        return raw_url.to_string();
    };
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let segs: Vec<&str> = parsed
        .path_segments()
        .map(|s| s.filter(|p| !p.is_empty()).collect())
        .unwrap_or_default();

    let owner = if matches!(
        host.as_str(),
        "raw.githubusercontent.com"
            | "github.com"
            | "gitlab.com"
            | "codeberg.org"
            | "bitbucket.org"
    ) {
        segs.first().copied()
    } else if host == "cdn.jsdelivr.net" && segs.first().is_some_and(|s| s.eq_ignore_ascii_case("gh")) {
        segs.get(1).copied()
    } else if let Some(sub) = host.strip_suffix(".github.io").or_else(|| host.strip_suffix(".gitlab.io")) {
        (!sub.is_empty() && !sub.contains('.')).then_some(sub)
    } else {
        None
    };

    if let Some(o) = owner {
        let mut chars = o.chars();
        if let Some(first) = chars.next() {
            return format!("{}{}", first.to_uppercase(), chars.as_str());
        }
    }
    let clean_host = host.strip_prefix("www.").unwrap_or(&host);
    if !clean_host.is_empty() {
        return clean_host.to_string();
    }
    raw_url.to_string()
}

/// Normalizes a stored repository display name: if empty or a legacy `owner/repo` slug
/// persisted by an earlier build, re-derives the author name from `url`.
pub fn normalize_repository_display_name(name: Option<&str>, url: &str) -> String {
    let trimmed = name.map(str::trim).unwrap_or("");
    let is_legacy_slug = !trimmed.is_empty()
        && !trimmed.chars().any(char::is_whitespace)
        && !trimmed.contains("://")
        && trimmed.split('/').filter(|s| !s.is_empty()).count() == 2;
    if trimmed.is_empty() || is_legacy_slug {
        repository_name_from_url(url)
    } else {
        trimmed.to_string()
    }
}

fn detect_apk_format(entries: &[Value]) -> &'static str {
    let is_aniyomi = entries.iter().any(|e| {
        let pkg = e.get("pkg").and_then(|v| v.as_str()).unwrap_or("");
        let name = e.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let apk = e.get("apk").and_then(|v| v.as_str()).unwrap_or("");
        pkg.contains(".animeextension.")
            || name.starts_with("Aniyomi:")
            || apk.to_ascii_lowercase().contains("aniyomi-")
    });
    if is_aniyomi {
        "aniyomi"
    } else {
        "mihon"
    }
}

fn infer_v2_lang(entry: &Value, pkg: &str) -> String {
    if let Some(sources) = entry.get("sources").and_then(|v| v.as_array()) {
        let mut langs: Vec<&str> = sources
            .iter()
            .filter_map(|s| {
                s.get("language")
                    .or_else(|| s.get("lang"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .collect();
        langs.sort_unstable();
        langs.dedup();
        if langs.len() == 1 {
            return langs[0].to_string();
        }
        if langs.len() > 1 {
            return "all".to_string();
        }
    }
    let parts: Vec<&str> = pkg.split('.').collect();
    if parts.len() >= 6 && (parts[3] == "extension" || parts[3] == "animeextension") {
        return parts[4].to_string();
    }
    "all".to_string()
}

/// Parses Keiyoushi / Mihon v2 JSON repository indices (`{ name, badgeLabel, extensionList: { extensions: [...] } }`).
pub fn parse_v2_apk_repository(body: &Value, repo_url: &str) -> Option<FetchedRepoIndex> {
    let raw_exts = body
        .pointer("/extensionList/extensions")
        .and_then(|v| v.as_array())?;
    let mut apks: Vec<Value> = Vec::with_capacity(raw_exts.len());
    for item in raw_exts {
        let Some(pkg) = item
            .get("packageName")
            .or_else(|| item.get("pkg"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(name) = item
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let apk_url = item
            .pointer("/resources/apkUrl")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| s.starts_with("http://") || s.starts_with("https://"));
        let Some(apk_url) = apk_url else {
            continue;
        };
        let apk_file = url::Url::parse(apk_url)
            .ok()
            .and_then(|u| {
                u.path_segments()
                    .and_then(|s| s.filter(|p| !p.is_empty()).next_back())
                    .map(ToString::to_string)
            })
            .unwrap_or_else(|| format!("{pkg}.apk"));
        let icon_url = item
            .pointer("/resources/iconUrl")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| s.starts_with("http://") || s.starts_with("https://"));
        let version = item
            .get("versionName")
            .or_else(|| item.get("version"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let nsfw = item
            .get("contentWarning")
            .and_then(|v| v.as_str())
            .is_some_and(|w| w.eq_ignore_ascii_case("CONTENT_WARNING_NSFW"))
            || item
                .get("nsfw")
                .is_some_and(|v| v.as_bool() == Some(true) || v.as_i64() == Some(1));
        let lang = infer_v2_lang(item, pkg);

        let mut normalized = json!({
            "pkg": pkg,
            "name": name,
            "apk": apk_file,
            "apk_url": apk_url,
            "version": version,
            "lang": lang,
            "nsfw": nsfw,
        });
        if let Some(icon) = icon_url {
            normalized
                .as_object_mut()
                .unwrap()
                .insert("icon_url".to_string(), json!(icon));
        }
        apks.push(normalized);
    }
    if apks.is_empty() {
        return None;
    }

    let fmt = detect_apk_format(&apks).to_string();
    let repo_name = body
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| Some(repository_name_from_url(repo_url)));
    let badge_label = body
        .get("badgeLabel")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let website = body
        .pointer("/contact/website")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
        .map(ToString::to_string);

    Some(FetchedRepoIndex {
        resolved_url: repo_url.to_string(),
        format: fmt,
        name: repo_name,
        badge_label,
        description: None,
        website,
        sources: vec![],
        apks,
    })
}

/// Resolves an APK download URL for either a v2 entry (absolute `apk_url`) or a v1 entry (`apk/<file>.apk`).
pub async fn resolve_apk_download_url(repo_url: &str, entry: &Value) -> Result<String, String> {
    if let Some(explicit) = entry
        .get("apk_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let parsed = validate_public_http_url(explicit).await?;
        if !parsed.path().to_ascii_lowercase().ends_with(".apk") {
            return Err("The repository lists an invalid APK URL".to_string());
        }
        return Ok(parsed.to_string());
    }
    let apk = entry
        .get("apk")
        .and_then(|v| v.as_str())
        .ok_or("Repository entry missing apk filename")?;
    if !apk.ends_with(".apk") || apk.contains('/') || apk.contains('\\') || apk.contains("..") {
        return Err("The repository lists an invalid APK name".to_string());
    }
    let base_repo = url::Url::parse(repo_url).map_err(|e| format!("Invalid repo URL: {e}"))?;
    let joined = base_repo
        .join(&format!("apk/{apk}"))
        .map_err(|e| format!("Invalid APK URL: {e}"))?;
    validate_public_http_url(joined.as_str()).await?;
    Ok(joined.to_string())
}

/// Resolves an extension icon URL for either a v2 entry (`icon_url`) or a v1 entry (`icon/<pkg>.png`).
pub fn resolve_apk_icon_url(repo_url: &str, entry: &Value, pkg: &str) -> Option<String> {
    if let Some(explicit) = entry
        .get("icon_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
    {
        return Some(normalize_repo_url(explicit));
    }
    let normalized_repo = normalize_repo_url(repo_url);
    url::Url::parse(&normalized_repo)
        .ok()
        .and_then(|u| u.join(&format!("icon/{pkg}.png")).ok())
        .map(|u| u.to_string())
}

async fn fetch_single_repo_index(
    http: &reqwest::Client,
    repo_url: &str,
) -> Result<FetchedRepoIndex, AddRepoError> {
    let parsed = validate_public_http_url(repo_url)
        .await
        .map_err(AddRepoError::Invalid)?;
    let mut resp = http
        .get(parsed)
        .send()
        .await
        .map_err(|e| AddRepoError::Upstream(format!("Could not reach repository: {e}")))?;
    if !resp.status().is_success() {
        return Err(AddRepoError::Upstream(format!(
            "Repository answered HTTP {}",
            resp.status()
        )));
    }
    const MAX_INDEX_BYTES: usize = 10 * 1024 * 1024;
    if resp.content_length().is_some_and(|len| len > MAX_INDEX_BYTES as u64) {
        return Err(AddRepoError::Invalid("Repository index exceeds 10 MiB limit".to_string()));
    }
    let mut index_bytes = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| AddRepoError::Upstream(format!("Failed reading repository index: {e}")))?
    {
        if chunk.len() > MAX_INDEX_BYTES - index_bytes.len() {
            return Err(AddRepoError::Invalid("Repository index exceeds 10 MiB limit".to_string()));
        }
        index_bytes.extend_from_slice(&chunk);
    }
    let body: Value = serde_json::from_slice(&index_bytes)
        .map_err(|e| AddRepoError::Invalid(format!("Invalid repository index JSON: {e}")))?;

    // Tachiyomi / Mihon / Aniyomi v1 APK repository index (JSON array of package objects).
    if let Some(arr) = body.as_array() {
        let valid: Vec<Value> = arr
            .iter()
            .filter(|item| {
                item.get("pkg").and_then(|v| v.as_str()).is_some_and(|s| !s.is_empty())
                    && item.get("apk").and_then(|v| v.as_str()).is_some_and(|s| !s.is_empty())
                    && item.get("name").and_then(|v| v.as_str()).is_some_and(|s| !s.is_empty())
            })
            .cloned()
            .collect();
        if valid.is_empty() {
            return Err(AddRepoError::Invalid(
                "This doesn't look like an extension repository: its list has no extension packages"
                    .to_string(),
            ));
        }
        let fmt = detect_apk_format(&valid).to_string();
        return Ok(FetchedRepoIndex {
            resolved_url: repo_url.to_string(),
            format: fmt,
            name: Some(repository_name_from_url(repo_url)),
            badge_label: None,
            description: None,
            website: None,
            sources: vec![],
            apks: valid,
        });
    }

    // Keiyoushi / Mihon v2 APK repository index (JSON object with `extensionList.extensions`).
    if let Some(v2) = parse_v2_apk_repository(&body, repo_url) {
        return Ok(v2);
    }

    // ProjektManga JS extension repository index (JSON object with `sources` array).
    let Some(sources) = body.get("sources").and_then(|v| v.as_array()).cloned() else {
        return Err(AddRepoError::Invalid(
            "Repository index does not match the expected shape (missing sources array)".to_string(),
        ));
    };
    let published = body.get("repository");
    let repo_name = published
        .and_then(|r| r.get("name"))
        .or_else(|| body.get("name"))
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
        .or_else(|| Some(repository_name_from_url(repo_url)));
    let badge_label = published
        .and_then(|r| r.get("badge_label"))
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    let description = published
        .and_then(|r| r.get("description"))
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    let website = published
        .and_then(|r| r.get("website"))
        .and_then(|v| v.as_str())
        .map(ToString::to_string);

    Ok(FetchedRepoIndex {
        resolved_url: repo_url.to_string(),
        format: "projekt".to_string(),
        name: repo_name,
        badge_label,
        description,
        website,
        sources,
        apks: vec![],
    })
}

pub async fn fetch_repo_index(
    http: &reqwest::Client,
    repo_url: &str,
) -> Result<FetchedRepoIndex, AddRepoError> {
    let candidates = repo_index_candidates(repo_url);
    let mut last_err: Option<AddRepoError> = None;
    for candidate in candidates {
        match fetch_single_repo_index(http, &candidate).await {
            Ok(idx) => return Ok(idx),
            Err(e) => last_err = Some(e),
        }
    }
    Err(last_err.unwrap_or_else(|| AddRepoError::Invalid("Invalid repository URL".to_string())))
}

pub async fn fetch_apk_index(http: &reqwest::Client, repo_url: &str) -> Result<Vec<Value>, String> {
    let idx = fetch_repo_index(http, repo_url).await.map_err(|e| match e {
        AddRepoError::Duplicate(m) | AddRepoError::Invalid(m) | AddRepoError::Upstream(m) => m,
    })?;
    if idx.apks.is_empty() {
        return Err("The repository index is not an APK index".to_string());
    }
    Ok(idx.apks)
}

pub async fn add_repository(
    http: &reqwest::Client,
    db_path: &Path,
    url: &str,
    explicit_name: Option<String>,
) -> Result<Value, AddRepoError> {
    let trimmed = url.trim().to_string();

    // Check duplicate first so we return 409 Conflict instead of 400.
    let db_check = db_path.to_path_buf();
    let url_check = trimmed.clone();
    let already_exists = tokio::task::spawn_blocking(move || -> bool {
        let Ok(conn) = db::open_db(&db_check) else {
            return false;
        };
        conn.query_row(
            "SELECT 1 FROM extension_repositories WHERE url = ?1",
            params![&url_check],
            |_| Ok(true),
        )
        .optional()
        .ok()
        .flatten()
        .unwrap_or(false)
    })
    .await
    .unwrap_or(false);
    if already_exists {
        return Err(AddRepoError::Duplicate(
            "This repository has already been added".to_string(),
        ));
    }

    let fetched = fetch_repo_index(http, &trimmed).await?;
    let canonical_url = fetched.resolved_url;

    // Also guard against duplicates on the normalized/resolved URL (e.g. index.pb -> index.min.json).
    if canonical_url != trimmed {
        let db_check2 = db_path.to_path_buf();
        let url_check2 = canonical_url.clone();
        let dup_canonical = tokio::task::spawn_blocking(move || -> bool {
            let Ok(conn) = db::open_db(&db_check2) else {
                return false;
            };
            conn.query_row(
                "SELECT 1 FROM extension_repositories WHERE url = ?1",
                params![&url_check2],
                |_| Ok(true),
            )
            .optional()
            .ok()
            .flatten()
            .unwrap_or(false)
        })
        .await
        .unwrap_or(false);
        if dup_canonical {
            return Err(AddRepoError::Duplicate(
                "This repository has already been added".to_string(),
            ));
        }
    }

    let name = explicit_name
        .filter(|s| !s.trim().is_empty())
        .or(fetched.name)
        .unwrap_or_else(|| repository_name_from_url(&canonical_url));
    let format = fetched.format;
    let badge_label = fetched.badge_label;
    let description = fetched.description;
    let website = fetched.website;
    let now = db::now_iso();
    let db_path = db_path.to_path_buf();

    tokio::task::spawn_blocking(move || -> rusqlite::Result<Value> {
        let conn = db::open_db(&db_path)?;
        let id = db::new_id();
        conn.execute(
            "INSERT INTO extension_repositories
               (id, name, url, format, badge_label, description, website, added_at, last_fetched_at, enabled)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, 1)",
            params![&id, &name, &canonical_url, &format, &badge_label, &description, &website, &now],
        )?;
        Ok(json!({
            "id": id,
            "name": name,
            "url": canonical_url,
            "format": format,
            "badge_label": badge_label,
            "description": description,
            "website": website,
            "added_at": now,
            "last_fetched_at": now,
            "enabled": true,
        }))
    })
    .await
    .map_err(|e| AddRepoError::Upstream(format!("Task error: {e}")))?
    .map_err(|e| AddRepoError::Upstream(format!("DB error: {e}")))
}

pub async fn install_extension_from_repo(
    http: &reqwest::Client,
    db_path: &Path,
    extensions_dir: &Path,
    sandbox: &SandboxPool,
    repository_id: &str,
    source_key: &str,
    acknowledge_unsigned: bool,
) -> Result<Value, String> {
    let db_p = db_path.to_path_buf();
    let rid = repository_id.to_string();
    let repo_url: String = tokio::task::spawn_blocking(move || -> rusqlite::Result<Option<String>> {
        let conn = db::open_db(&db_p)?;
        conn.query_row(
            "SELECT url FROM extension_repositories WHERE id = ?1",
            params![&rid],
            |r| r.get(0),
        )
        .optional()
    })
    .await
    .map_err(|e| format!("Task error: {e}"))?
    .map_err(|e| format!("DB error: {e}"))?
    .ok_or_else(|| "Extension repository not found".to_string())?;
    let trust = crate::extension_trust::ExtensionTrust::load(&repo_url, acknowledge_unsigned)?;

    let reserved = source_key.to_ascii_lowercase();
    if ["aniyomi-", "suwayomi-", "torrent-", "local-"].iter().any(|prefix| reserved.starts_with(prefix)) {
        return Err("That source key is reserved for a built-in integration".into());
    }

    let fetched = fetch_repo_index(http, &repo_url).await.map_err(|e| match e {
        AddRepoError::Duplicate(m) | AddRepoError::Invalid(m) | AddRepoError::Upstream(m) => m,
    })?;
    if fetched.format != "projekt" {
        return Err("APK repositories must install through an extension engine".into());
    }
    let sources = fetched.sources;
    let entry = sources
        .into_iter()
        .find(|s| {
            s.get("id")
                .or_else(|| s.get("source_key"))
                .and_then(|v| v.as_str())
                == Some(source_key)
        })
        .ok_or_else(|| format!("Source \"{source_key}\" not found in repository"))?;
    let entry = trust.verify(&repo_url, source_key, entry)?;
    if entry.get("api_version").is_some_and(|value| value.as_u64() != Some(1)) {
        return Err("Unsupported extension contract version".into());
    }

    let entry_url_raw = entry
        .get("entry_url")
        .or_else(|| entry.get("entryUrl"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Source listing missing entry_url".to_string())?;
    let base_repo_url = url::Url::parse(&repo_url).map_err(|e| format!("Invalid repo URL: {e}"))?;
    let entry_url = base_repo_url
        .join(entry_url_raw)
        .map_err(|e| format!("Invalid entry URL: {e}"))?;
    validate_public_http_url(entry_url.as_str()).await?;

    let mut resp = http
        .get(entry_url.clone())
        .send()
        .await
        .map_err(|e| format!("Failed downloading bundle: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Bundle download answered HTTP {}", resp.status()));
    }
    const MAX_BUNDLE_BYTES: usize = 10 * 1024 * 1024;
    if resp.content_length().is_some_and(|length| length > MAX_BUNDLE_BYTES as u64) {
        return Err("Extension bundle exceeds 10 MiB".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("Failed reading bundle bytes: {e}"))? {
        if chunk.len() > MAX_BUNDLE_BYTES - bytes.len() {
            return Err("Extension bundle exceeds 10 MiB".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() {
        return Err("Extension bundle is empty".into());
    }
    let actual_hash = hex_sha256(&bytes);
    if let Some(bundle) = entry.get("bundle") {
        if bundle["sha256"].as_str() != Some(&actual_hash) || bundle["size"].as_u64() != Some(bytes.len() as u64) {
            return Err("Downloaded extension did not match the listing checksum and size".into());
        }
    }

    if let Some(expected_hash) = entry
        .get("sha256")
        .or_else(|| entry.get("source_code_hash"))
        .and_then(|v| v.as_str())
    {
        if !expected_hash.eq_ignore_ascii_case(&actual_hash) {
            return Err("Downloaded bundle SHA-256 did not match repository listing".to_string());
        }
    }

    let name = entry
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or(source_key)
        .to_string();
    let lang = entry
        .get("lang")
        .and_then(|v| v.as_str())
        .unwrap_or("en")
        .to_string();
    let base_url = entry
        .get("base_url")
        .or_else(|| entry.get("baseUrl"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let is_nsfw = entry
        .get("is_nsfw")
        .or_else(|| entry.get("isNSFW"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let content_rating = entry
        .get("content_rating")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    let kind = entry
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("manga")
        .to_string();
    let version = entry
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or("1.0.0")
        .to_string();
    let allowed_hosts = entry
        .get("allowed_hosts")
        .or_else(|| entry.get("allowedHosts"))
        .cloned()
        .unwrap_or_else(|| json!([]));
    let allowed_hosts_str = serde_json::to_string(&allowed_hosts).unwrap_or_else(|_| "[]".into());
    let description = entry
        .get("description")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    let homepage = entry
        .get("homepage")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    let icon_url = entry
        .get("icon_url")
        .or_else(|| entry.get("iconUrl"))
        .and_then(|v| v.as_str())
        .and_then(|raw| base_repo_url.join(raw).ok())
        .map(|u| u.to_string());

    let db_p = db_path.to_path_buf();
    let rid = repository_id.to_string();
    let sk = source_key.to_string();
    let ext_dir = extensions_dir.to_path_buf();
    let now = db::now_iso();
    let entry_url_str = entry_url.to_string();
    let icon_url_db = icon_url.clone();
    let actual_hash_db = actual_hash.clone();

    let installed_id = tokio::task::spawn_blocking(move || -> Result<String, String> {
        let conn = db::open_db(&db_p).map_err(|e| format!("DB error: {e}"))?;
        let existing: Option<String> = conn
            .query_row(
                "SELECT id FROM installed_extensions WHERE repository_id = ?1 AND source_key = ?2",
                params![&rid, &sk],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("DB error: {e}"))?;
        let id = existing.unwrap_or_else(db::new_id);
        let dir = ext_dir.join(&id);
        std::fs::create_dir_all(&dir).map_err(|e| format!("Create extension dir failed: {e}"))?;
        std::fs::write(dir.join("bundle.js"), &bytes)
            .map_err(|e| format!("Write extension bundle failed: {e}"))?;

        conn.execute(
            "INSERT INTO installed_extensions
               (id, repository_id, source_key, name, lang, base_url, is_nsfw, content_rating, kind,
                allowed_hosts, version, api_version, entry_url, description, homepage, icon_url,
                source_code_hash, installed_at, updated_at, enabled)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 1, ?12, ?13, ?14, ?15, ?16, ?17, ?17, 1)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               lang = excluded.lang,
               base_url = excluded.base_url,
               is_nsfw = excluded.is_nsfw,
               content_rating = excluded.content_rating,
               kind = excluded.kind,
               allowed_hosts = excluded.allowed_hosts,
               version = excluded.version,
               entry_url = excluded.entry_url,
               description = excluded.description,
               homepage = excluded.homepage,
               icon_url = excluded.icon_url,
               source_code_hash = excluded.source_code_hash,
               updated_at = excluded.updated_at,
               enabled = 1",
            params![
                &id,
                &rid,
                &sk,
                &name,
                &lang,
                &base_url,
                is_nsfw,
                &content_rating,
                &kind,
                &allowed_hosts_str,
                &version,
                &entry_url_str,
                &description,
                &homepage,
                &icon_url_db,
                &actual_hash_db,
                &now,
            ],
        )
        .map_err(|e| format!("DB error: {e}"))?;
        Ok(id)
    })
    .await
    .map_err(|e| format!("Task error: {e}"))??;

    // Download icon offline best-effort.
    if let (Some(ref ic), Some(ext_dir)) = (&icon_url, safe_extension_dir(extensions_dir, &installed_id)) {
        if validate_public_http_url(ic).await.is_ok() {
            if let Ok(r) = http.get(ic).send().await {
                if r.status().is_success() {
                    if let Ok(image) = crate::raster_image::RasterImage::read_response(r, 2 * 1024 * 1024).await {
                        let filename = format!("icon.{}", image.kind.extension());
                        let _ = tokio::fs::write(ext_dir.join(filename), &image.bytes).await;
                    }
                }
            }
        }
    }

    sandbox.dispose_source(source_key).await;

    Ok(json!({
        "id": installed_id,
        "repository_id": repository_id,
        "source_key": source_key,
        "source_code_hash": actual_hash,
        "enabled": true,
    }))
}

/// Resolves `<extensions_dir>/<id>` only when `id` is a single normal path segment
/// contained inside `extensions_dir` (rejecting traversal, separators, drive prefixes, and symlink escapes).
pub fn safe_extension_dir(extensions_dir: &Path, id: &str) -> Option<PathBuf> {
    if id.is_empty() || id.contains(['/', '\\', ':', '\0']) {
        return None;
    }
    let mut parts = Path::new(id).components();
    if !matches!(
        (parts.next(), parts.next()),
        (Some(std::path::Component::Normal(_)), None)
    ) {
        return None;
    }
    let candidate = extensions_dir.join(id);
    if let (Ok(base), Ok(resolved)) = (
        std::fs::canonicalize(extensions_dir),
        std::fs::canonicalize(&candidate),
    ) {
        if !resolved.starts_with(&base) {
            return None;
        }
    }
    Some(candidate)
}

pub fn find_extension_icon(extensions_dir: &Path, id: &str) -> Option<PathBuf> {
    let dir = safe_extension_dir(extensions_dir, id)?;
    let canonical_base = std::fs::canonicalize(extensions_dir).ok()?;
    for name in ["icon.png", "icon.webp", "icon.jpg", "icon.jpeg", "icon.gif", "icon.avif"] {
        let p = dir.join(name);
        if let Ok(canonical) = std::fs::canonicalize(&p) {
            if canonical.starts_with(&canonical_base) && canonical.is_file() {
                return Some(canonical);
            }
        }
    }
    None
}
