//! Native Rust local comic archive library (CBZ, ZIP, EPUB, and image folders)
//! matching `apps/web/src/lib/local-archives.ts` (`LocalArchiveBridge`).

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalArchiveRecord {
    pub id: String,
    pub title: String,
    #[serde(rename = "importedAt")]
    pub imported_at: String,
    #[serde(rename = "pageCount")]
    pub page_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub series: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub writer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub genre: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub linked: Option<bool>,
    #[serde(rename = "contentKey", skip_serializing_if = "Option::is_none")]
    pub content_key: Option<String>,
    /// Internal path (folder or archive file); stripped before returning to web UI if needed,
    /// kept in on-disk index JSON.
    #[serde(rename = "sourcePath")]
    pub source_path: String,
    #[serde(rename = "isFolder")]
    pub is_folder: bool,
    #[serde(default, rename = "libraryFolder", skip_serializing_if = "Option::is_none")]
    pub library_folder: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pages: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ArchiveStore {
    #[serde(default)]
    archives: Vec<LocalArchiveRecord>,
    #[serde(default, rename = "libraryFolders")]
    library_folders: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    electron_imported: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct LibraryScan {
    pub added: usize,
    pub removed: usize,
    pub failed: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct ArchivePagePayload {
    #[serde(rename = "bytesBase64")]
    pub bytes_base64: String,
    pub mime: String,
}

fn index_path(data_dir: &Path) -> PathBuf {
    data_dir.join("local-archives-index.json")
}

fn archives_storage_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("local-archives")
}

use std::sync::{Mutex as StdMutex, OnceLock};

fn store_lock() -> &'static StdMutex<()> {
    static LOCK: OnceLock<StdMutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| StdMutex::new(()))
}

fn try_load_store(data_dir: &Path) -> Result<ArchiveStore, String> {
    match std::fs::read_to_string(index_path(data_dir)) {
        Ok(raw) => serde_json::from_str(&raw)
            .map_err(|e| format!("Corrupt local-archives-index.json: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(ArchiveStore::default()),
        Err(e) => Err(format!("Could not read local-archives-index.json: {e}")),
    }
}

fn load_store(data_dir: &Path) -> ArchiveStore {
    try_load_store(data_dir).unwrap_or_default()
}

fn save_store(data_dir: &Path, store: &ArchiveStore) -> Result<(), String> {
    std::fs::create_dir_all(data_dir).map_err(|e| format!("Create data dir failed: {e}"))?;
    let raw = serde_json::to_string_pretty(store).map_err(|e| format!("Serialize store: {e}"))?;
    let index = index_path(data_dir);
    let temp = index.with_extension(format!("{}.tmp", pm_server::db::new_id()));
    let result = std::fs::write(&temp, raw).and_then(|()| std::fs::rename(&temp, &index));
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result.map_err(|e| format!("Write store: {e}"))
}

pub fn profile_dir(data_dir: &Path, user: Option<&str>) -> PathBuf {
    match user {
        Some(id) => data_dir.join("archive-profiles").join(pm_server::legacy_profile::profile_key(id)),
        None => data_dir.to_path_buf(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ElectronArchive {
    id: String,
    title: String,
    imported_at: String,
    pages: Vec<String>,
    series: Option<String>,
    content_key: Option<String>,
    source: Option<ElectronArchiveSource>,
    info: Option<ElectronComicInfo>,
    library_folder: Option<String>,
}

#[derive(Deserialize)]
struct ElectronArchiveSource {
    kind: String,
    path: PathBuf,
}

#[derive(Deserialize)]
struct ElectronComicInfo {
    writer: Option<String>,
    series: Option<String>,
}

pub fn import_electron_archives(
    root: &Path,
    data_dir: &Path,
    user_ids: &[String],
) -> Result<(), String> {
    for user in std::iter::once(None).chain(user_ids.iter().map(|id| Some(id.as_str()))) {
        let key = pm_server::legacy_profile::profile_key(user.unwrap_or("anonymous"));
        let source = root.join("local-archives").join(key);
        if source.is_dir() {
            import_electron_archive_profile(&source, &profile_dir(data_dir, user))?;
        }
    }
    Ok(())
}

fn read_electron_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T, String> {
    let read = || -> Result<T, Box<dyn std::error::Error>> {
        let metadata = std::fs::symlink_metadata(path)?;
        if !metadata.is_file() || metadata.len() > 512 * 1024 {
            return Err("Invalid metadata file".into());
        }
        Ok(serde_json::from_reader(std::fs::File::open(path)?)?)
    };
    read().map_err(|e| format!("Read {}: {e}", path.display()))
}

fn valid_archive_page_path(name: &str) -> bool {
    !name.contains(['\\', ':'])
        && !name.starts_with('/')
        && name.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

fn import_electron_archive_profile(source: &Path, data_dir: &Path) -> Result<(), String> {
    let mut store: ArchiveStore = if index_path(data_dir).exists() {
        // Preserve the active index if it cannot be read.
        serde_json::from_reader(
            std::fs::File::open(index_path(data_dir)).map_err(|e| e.to_string())?,
        ).map_err(|e| format!("Read existing archive index: {e}"))?
    } else {
        ArchiveStore::default()
    };
    if store.electron_imported {
        return Ok(());
    }
    let folders = source.join("library-folders.json");
    if folders.exists() {
        let folders: Vec<String> = read_electron_json(&folders)?;
        for folder in folders {
            let path = Path::new(&folder);
            if path.is_absolute() && !is_unc_network_path(path) && !store.library_folders.contains(&folder) {
                store.library_folders.push(folder);
            }
        }
    }
    for item in std::fs::read_dir(source).map_err(|e| e.to_string())? {
        let item = item.map_err(|e| e.to_string())?;
        let Some(id) = item.file_name().to_str().map(ToOwned::to_owned) else {
            continue;
        };
        if !item.file_type().map_err(|e| e.to_string())?.is_dir()
            || id.len() != 36
            || !id.bytes().enumerate().all(|(i, b)| {
                if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() }
            })
            || store.archives.iter().any(|a| a.id == id)
        {
            continue;
        }
        let manifest: ElectronArchive = read_electron_json(&item.path().join("manifest.json"))?;
        if manifest.id != id || manifest.pages.is_empty() || manifest.pages.len() > 2000
            || manifest.pages.iter().any(|name| !valid_archive_page_path(name) || !is_image_name(name))
        {
            return Err(format!("Invalid Electron archive manifest for {id}."));
        }
        let (file, is_folder, linked) = if let Some(link) = manifest.source {
            if !link.path.is_absolute() || is_unc_network_path(&link.path)
                || !matches!(link.kind.as_str(), "zip" | "folder")
            {
                return Err(format!("Invalid Electron archive source for {id}."));
            }
            (link.path, link.kind == "folder", true)
        } else {
            let dest = archives_storage_dir(data_dir).join(&id);
            std::fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
            for name in &manifest.pages {
                if name.contains('/') {
                    return Err(format!("Invalid copied comic page name in {id}."));
                }
                let from = item.path().join(name);
                let to = dest.join(name);
                let metadata = std::fs::symlink_metadata(&from).map_err(|e| e.to_string())?;
                if !metadata.is_file() || metadata.len() > MAX_PAGE_BYTES {
                    return Err(format!("Invalid copied comic page in {id}."));
                }
                let part = to.with_extension(format!("{}.tmp", pm_server::db::new_id()));
                let result = std::fs::copy(&from, &part).and_then(|_| std::fs::rename(&part, &to));
                if result.is_err() {
                    let _ = std::fs::remove_file(&part);
                }
                result.map_err(|e| e.to_string())?;
            }
            (dest, true, false)
        };
        let (writer, info_series) = manifest.info.map_or((None, None), |info| (info.writer, info.series));
        store.archives.push(LocalArchiveRecord {
            id,
            title: manifest.title,
            imported_at: manifest.imported_at,
            page_count: manifest.pages.len(),
            series: manifest.series.or(info_series),
            writer,
            summary: None,
            genre: None,
            linked: Some(linked),
            content_key: manifest.content_key,
            source_path: file.to_string_lossy().into_owned(),
            is_folder,
            library_folder: manifest.library_folder,
            pages: Some(manifest.pages),
        });
    }
    store.electron_imported = true;
    save_store(data_dir, &store)
}

const MAX_PAGE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_COPY_IN_BYTES: u64 = 100 * 1024 * 1024;
const LIBRARY_FOLDER_LIMIT: usize = 20;
const LIBRARY_ITEM_LIMIT: usize = 5_000;

fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("image/jpeg");
    }
    if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some("image/png");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let brand = &bytes[8..12];
        if matches!(brand, b"avif" | b"avis" | b"mif1" | b"msf1") {
            return Some("image/avif");
        }
    }
    None
}

fn looks_like_markup_or_script(bytes: &[u8]) -> bool {
    let head = std::str::from_utf8(&bytes[..bytes.len().min(96)])
        .unwrap_or("")
        .trim_start_matches('\u{feff}')
        .trim_start()
        .to_ascii_lowercase();
    head.starts_with("<svg")
        || head.starts_with("<?xml")
        || head.starts_with("<!doctype")
        || head.starts_with("<html")
        || head.starts_with("<script")
        || head.starts_with("<!--")
}

/// Rename-stable SHA-256 over up to the first 1 MiB + last 64 KiB + total file length.
fn hash_file_content(path: &Path) -> Result<String, String> {
    use std::io::{Seek, SeekFrom};
    let mut f = std::fs::File::open(path).map_err(|e| format!("Open file for hashing: {e}"))?;
    let len = f.metadata().map_err(|e| format!("Stat file: {e}"))?.len();
    let mut hasher = Sha256::new();
    hasher.update(len.to_le_bytes());
    let head_len = len.min(1024 * 1024) as usize;
    let mut buf = vec![0u8; head_len];
    f.read_exact(&mut buf).map_err(|e| format!("Read file head: {e}"))?;
    hasher.update(&buf);
    if len > 1024 * 1024 {
        let tail_len = (len - 1024 * 1024).min(64 * 1024) as usize;
        f.seek(SeekFrom::End(-(tail_len as i64)))
            .map_err(|e| format!("Seek file tail: {e}"))?;
        let mut tail = vec![0u8; tail_len];
        f.read_exact(&mut tail).map_err(|e| format!("Read file tail: {e}"))?;
        hasher.update(&tail);
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn is_image_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower.contains("__macosx/") || Path::new(name).file_name().and_then(|n| n.to_str()).map(|n| n.starts_with('.')).unwrap_or(false) {
        return false;
    }
    lower.ends_with(".jpg")
        || lower.ends_with(".jpeg")
        || lower.ends_with(".png")
        || lower.ends_with(".webp")
        || lower.ends_with(".gif")
        || lower.ends_with(".avif")
}

fn mime_for_name(name: &str) -> &'static str {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".avif") {
        "image/avif"
    } else {
        "image/jpeg"
    }
}

fn is_supported_archive_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| matches!(e.to_ascii_lowercase().as_str(), "cbz" | "zip" | "epub"))
        .unwrap_or(false)
}

/// Natural alphanumeric comparator ("page2.jpg" < "page10.jpg").
fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let mut ai = a.chars().peekable();
    let mut bi = b.chars().peekable();
    loop {
        match (ai.peek(), bi.peek()) {
            (None, None) => return std::cmp::Ordering::Equal,
            (None, Some(_)) => return std::cmp::Ordering::Less,
            (Some(_), None) => return std::cmp::Ordering::Greater,
            (Some(&ac), Some(&bc)) if ac.is_ascii_digit() && bc.is_ascii_digit() => {
                let mut an = String::new();
                while let Some(&c) = ai.peek() {
                    if c.is_ascii_digit() {
                        an.push(c);
                        ai.next();
                    } else {
                        break;
                    }
                }
                let mut bn = String::new();
                while let Some(&c) = bi.peek() {
                    if c.is_ascii_digit() {
                        bn.push(c);
                        bi.next();
                    } else {
                        break;
                    }
                }
                let av: u128 = an.parse().unwrap_or(0);
                let bv: u128 = bn.parse().unwrap_or(0);
                let ord = av.cmp(&bv).then_with(|| an.len().cmp(&bn.len()));
                if ord != std::cmp::Ordering::Equal {
                    return ord;
                }
            }
            (Some(_), Some(_)) => {
                let ac = ai.next().unwrap().to_ascii_lowercase();
                let bc = bi.next().unwrap().to_ascii_lowercase();
                if ac != bc {
                    return ac.cmp(&bc);
                }
            }
        }
    }
}

fn extract_xml_tag(xml: &str, tag: &str) -> Option<String> {
    if xml.len() > 64 * 1024 || xml.contains("<!DOCTYPE") || xml.contains("<!ENTITY") {
        return None;
    }
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    let val = xml[start..end].trim();
    if val.is_empty() {
        None
    } else {
        Some(
            val.replace("&amp;", "&")
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&quot;", "\"")
                .replace("&apos;", "'"),
        )
    }
}

fn hash_bytes(bytes: &[u8]) -> String {
    let d = Sha256::digest(bytes);
    d.iter().map(|b| format!("{b:02x}")).collect()
}

fn normalize_zip_rel(base_dir: &str, href: &str) -> String {
    let stripped = href.split('#').next().unwrap_or(href).split('?').next().unwrap_or(href);
    let combined = if base_dir.is_empty() || stripped.starts_with('/') {
        stripped.trim_start_matches('/').to_string()
    } else {
        format!("{base_dir}/{stripped}")
    };
    let mut parts: Vec<&str> = Vec::new();
    for seg in combined.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    parts.join("/")
}

fn extract_tag_attr(tag: &str, attr: &str) -> Option<String> {
    for quote in ['"', '\''] {
        let pat = format!("{attr}={quote}");
        let mut offset = 0usize;
        while let Some(rel) = tag[offset..].find(&pat) {
            let idx = offset + rel;
            let boundary_ok = idx == 0
                || tag.as_bytes()[idx - 1].is_ascii_whitespace();
            if boundary_ok {
                let after = &tag[idx + pat.len()..];
                if let Some(end) = after.find(quote) {
                    return Some(after[..end].to_string());
                }
                break;
            }
            offset = idx + 1;
        }
    }
    None
}

fn order_epub_pages(images: &[String], docs: &std::collections::HashMap<String, String>) -> Vec<String> {
    // 1. Locate OPF via META-INF/container.xml full-path, falling back to first `.opf`.
    let container_opf = docs
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("META-INF/container.xml"))
        .and_then(|(_, xml)| extract_tag_attr(xml, "full-path"));
    let opf_entry = container_opf
        .as_deref()
        .and_then(|p| docs.iter().find(|(k, _)| k.eq_ignore_ascii_case(p)))
        .or_else(|| docs.iter().find(|(k, _)| k.to_ascii_lowercase().ends_with(".opf")));
    let Some((opf_path, opf)) = opf_entry else {
        let mut sorted = images.to_vec();
        sorted.sort_by(|a, b| natural_cmp(a, b));
        return sorted;
    };

    let opf_dir = opf_path
        .rsplit_once('/')
        .map(|(d, _)| d)
        .unwrap_or("");
    let by_lower: std::collections::HashMap<String, &String> = images
        .iter()
        .map(|img| (img.to_ascii_lowercase(), img))
        .collect();
    let docs_by_lower: std::collections::HashMap<String, (&String, &String)> = docs
        .iter()
        .map(|(k, v)| (k.to_ascii_lowercase(), (k, v)))
        .collect();

    // 2. Parse <manifest> <item id="..." href="..."/>
    let mut manifest_hrefs: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut scan = opf.as_str();
    while let Some(idx) = scan.find("<item") {
        let after = &scan[idx + 5..];
        let Some(end) = after.find('>') else { break };
        let tag = &after[..end];
        if !tag.starts_with("ref") {
            if let (Some(id), Some(href)) = (extract_tag_attr(tag, "id"), extract_tag_attr(tag, "href")) {
                manifest_hrefs.insert(id, normalize_zip_rel(opf_dir, &href));
            }
        }
        scan = &after[end + 1..];
    }

    // 3. Walk <spine> <itemref idref="..."/> in exact reading order, extracting image references.
    let mut ordered = Vec::with_capacity(images.len());
    let mut seen: HashSet<String> = HashSet::new();
    let mut spine_scan = opf.as_str();
    while let Some(idx) = spine_scan.find("<itemref") {
        let after = &spine_scan[idx + 8..];
        let Some(end) = after.find('>') else { break };
        let tag = &after[..end];
        if let Some(idref) = extract_tag_attr(tag, "idref") {
            if let Some(doc_rel) = manifest_hrefs.get(&idref) {
                if let Some(matched_img) = by_lower.get(&doc_rel.to_ascii_lowercase()) {
                    if seen.insert((*matched_img).clone()) {
                        ordered.push((*matched_img).clone());
                    }
                } else if let Some((doc_key, html)) = docs_by_lower.get(&doc_rel.to_ascii_lowercase()) {
                    let html_dir = doc_key.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
                    let mut h = html.as_str();
                    while let Some(pos) = h.find('<') {
                        let after_lt = &h[pos + 1..];
                        let Some(gt) = after_lt.find('>') else { break };
                        let el = &after_lt[..gt];
                        let el_lower = el.to_ascii_lowercase();
                        let img_ref = if el_lower.starts_with("img") {
                            extract_tag_attr(el, "src")
                        } else if el_lower.starts_with("image") {
                            extract_tag_attr(el, "xlink:href").or_else(|| extract_tag_attr(el, "href"))
                        } else {
                            None
                        };
                        if let Some(raw_href) = img_ref {
                            let resolved = normalize_zip_rel(html_dir, &raw_href);
                            if let Some(matched_img) = by_lower.get(&resolved.to_ascii_lowercase()) {
                                if seen.insert((*matched_img).clone()) {
                                    ordered.push((*matched_img).clone());
                                }
                            }
                        }
                        h = &after_lt[gt + 1..];
                    }
                }
            }
        }
        spine_scan = &after[end + 1..];
    }

    // 4. Append any remaining images not explicitly referenced in spine in natural order.
    let mut rest: Vec<String> = images
        .iter()
        .filter(|i| !seen.contains(*i))
        .cloned()
        .collect();
    rest.sort_by(|a, b| natural_cmp(a, b));
    ordered.extend(rest);
    ordered
}

fn is_unc_network_path(path: &Path) -> bool {
    let s = path.to_string_lossy();
    s.starts_with(r"\\") || s.starts_with("//")
}

fn comic_display_title(
    series: Option<&str>,
    number: Option<&str>,
    xml_title: Option<&str>,
    fallback: &str,
) -> String {
    let mut parts = Vec::new();
    if let Some(s) = series.filter(|v| !v.is_empty()) {
        if let Some(n) = number.filter(|v| !v.is_empty()) {
            parts.push(format!("{s} #{n}"));
        } else {
            parts.push(s.to_string());
        }
    }
    if let Some(t) = xml_title.filter(|v| !v.is_empty() && Some(*v) != series) {
        parts.push(t.to_string());
    }
    let combined = if parts.is_empty() {
        fallback.to_string()
    } else {
        parts.join(" · ")
    };
    combined.chars().take(200).collect()
}

#[derive(Default)]
struct ComicXmlMeta {
    series: Option<String>,
    number: Option<String>,
    title: Option<String>,
    writer: Option<String>,
    summary: Option<String>,
    genre: Option<String>,
}

fn parse_comic_info(xml: &str) -> ComicXmlMeta {
    ComicXmlMeta {
        series: extract_xml_tag(xml, "Series"),
        number: extract_xml_tag(xml, "Number"),
        title: extract_xml_tag(xml, "Title"),
        writer: extract_xml_tag(xml, "Writer"),
        summary: extract_xml_tag(xml, "Summary"),
        genre: extract_xml_tag(xml, "Genre"),
    }
}

fn inspect_archive_file(
    path: &Path,
) -> Result<(Vec<String>, ComicXmlMeta, String), String> {
    let content_key = hash_file_content(path)?;
    let file = std::fs::File::open(path).map_err(|e| format!("Open archive failed: {e}"))?;
    let is_epub = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("epub"));
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("Invalid CBZ/ZIP/EPUB: {e}"))?;
    let mut pages = Vec::new();
    let mut epub_docs = std::collections::HashMap::new();
    let mut comic_meta = ComicXmlMeta::default();

    const MAX_ARCHIVE_ENTRIES: usize = 10_000;
    const MAX_ARCHIVE_PAGES: usize = 5_000;
    const MAX_COMICINFO_BYTES: u64 = 64 * 1024;
    const MAX_OPF_BYTES: u64 = 256 * 1024;
    const MAX_EPUB_DOCS: usize = 600;
    const MAX_EPUB_DOCS_TOTAL_BYTES: usize = 8 * 1024 * 1024;
    let mut epub_docs_bytes = 0usize;
    let entry_count = archive.len().min(MAX_ARCHIVE_ENTRIES);
    for i in 0..entry_count {
        let Ok(entry) = archive.by_index(i) else {
            continue;
        };
        if entry.is_dir() {
            continue;
        }
        let Ok(name_cow) = entry.name() else {
            continue;
        };
        let name = name_cow.into_owned();
        let lower = name.to_ascii_lowercase();
        if lower.ends_with("comicinfo.xml") && entry.size() < MAX_COMICINFO_BYTES {
            let mut xml = String::new();
            if entry.take(MAX_COMICINFO_BYTES + 1).read_to_string(&mut xml).is_ok()
                && (xml.len() as u64) <= MAX_COMICINFO_BYTES
            {
                comic_meta = parse_comic_info(&xml);
            }
        } else if is_epub
            && epub_docs.len() < MAX_EPUB_DOCS
            && epub_docs_bytes < MAX_EPUB_DOCS_TOTAL_BYTES
            && (lower == "meta-inf/container.xml"
                || lower.ends_with(".opf")
                || lower.ends_with(".xhtml")
                || lower.ends_with(".html")
                || lower.ends_with(".htm"))
            && entry.size() < MAX_OPF_BYTES
        {
            let mut txt = String::new();
            if entry.take(MAX_OPF_BYTES + 1).read_to_string(&mut txt).is_ok()
                && (txt.len() as u64) <= MAX_OPF_BYTES
                && epub_docs_bytes.saturating_add(txt.len()) <= MAX_EPUB_DOCS_TOTAL_BYTES
            {
                epub_docs_bytes += txt.len();
                epub_docs.insert(name, txt);
            }
        } else if is_image_name(&name) && pages.len() < MAX_ARCHIVE_PAGES {
            // Verify magic bytes so disguised non-image entries are never indexed.
            let mut head = [0u8; 16];
            let n = entry.take(16).read(&mut head).unwrap_or(0);
            if sniff_image_mime(&head[..n]).is_some() {
                pages.push(name);
            }
        }
    }
    if pages.is_empty() {
        return Err("Archive contains no supported image pages".to_string());
    }
    if is_epub && !epub_docs.is_empty() {
        pages = order_epub_pages(&pages, &epub_docs);
    } else {
        pages.sort_by(|a, b| natural_cmp(a, b));
    }
    Ok((pages, comic_meta, content_key))
}

fn inspect_image_folder(dir: &Path) -> Result<(Vec<String>, ComicXmlMeta, String), String> {
    let entries = std::fs::read_dir(dir).map_err(|e| format!("Read folder failed: {e}"))?;
    let mut comic_meta = ComicXmlMeta::default();
    let mut sized_pages: Vec<(String, u64)> = Vec::new();
    for entry in entries.flatten() {
        if entry.file_type().is_ok_and(|ft| ft.is_symlink()) {
            continue;
        }
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let Some(name) = p.file_name().and_then(|n| n.to_str()).map(ToString::to_string) else {
            continue;
        };
        if name.eq_ignore_ascii_case("comicinfo.xml") {
            if let Ok(meta) = std::fs::metadata(&p) {
                if meta.len() <= 64 * 1024 {
                    if let Ok(xml) = std::fs::read_to_string(&p) {
                        comic_meta = parse_comic_info(&xml);
                    }
                }
            }
            continue;
        }
        if is_image_name(&name) {
            let mut head = [0u8; 16];
            if let Ok(mut f) = std::fs::File::open(&p) {
                let n = f.read(&mut head).unwrap_or(0);
                if sniff_image_mime(&head[..n]).is_some() {
                    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
                    sized_pages.push((name, len));
                }
            }
        }
    }
    if sized_pages.is_empty() {
        return Err("Folder contains no supported image pages".to_string());
    }
    sized_pages.sort_by(|a, b| natural_cmp(&a.0, &b.0));
    let mut hasher = Sha256::new();
    for (name, len) in &sized_pages {
        hasher.update(name.as_bytes());
        hasher.update(b":");
        hasher.update(len.to_le_bytes());
        hasher.update(b"\n");
    }
    let content_key: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
    let pages = sized_pages.into_iter().map(|(n, _)| n).collect();
    Ok((pages, comic_meta, content_key))
}

fn make_record(
    path: &Path,
    linked: bool,
    series_hint: Option<String>,
) -> Result<LocalArchiveRecord, String> {
    let title = path
        .file_stem()
        .or_else(|| path.file_name())
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled")
        .to_string();
    let now = chrono::Utc::now().to_rfc3339();
    let id_hash = hash_bytes(format!("{}:{now}", path.to_string_lossy()).as_bytes());
    let id = id_hash[..16].to_string();

    if path.is_dir() {
        let (pages, meta, content_key) = inspect_image_folder(path)?;
        let display_title = comic_display_title(
            meta.series.as_deref(),
            meta.number.as_deref(),
            meta.title.as_deref(),
            &title,
        );
        Ok(LocalArchiveRecord {
            id,
            title: display_title,
            imported_at: now,
            page_count: pages.len(),
            series: meta.series.or(series_hint),
            writer: meta.writer,
            summary: meta.summary,
            genre: meta.genre,
            linked: if linked { Some(true) } else { None },
            content_key: Some(content_key),
            source_path: path.to_string_lossy().to_string(),
            is_folder: true,
            library_folder: None,
            pages: Some(pages),
        })
    } else if is_supported_archive_file(path) {
        let (pages, meta, content_key) = inspect_archive_file(path)?;
        let display_title = comic_display_title(
            meta.series.as_deref(),
            meta.number.as_deref(),
            meta.title.as_deref(),
            &title,
        );
        Ok(LocalArchiveRecord {
            id,
            title: display_title,
            imported_at: now,
            page_count: pages.len(),
            series: meta.series.or(series_hint),
            writer: meta.writer,
            summary: meta.summary,
            genre: meta.genre,
            linked: if linked { Some(true) } else { None },
            content_key: Some(content_key),
            source_path: path.to_string_lossy().to_string(),
            is_folder: false,
            library_folder: None,
            pages: Some(pages),
        })
    } else {
        Err("Unsupported comic format (expected CBZ, ZIP, EPUB, or image folder)".to_string())
    }
}

pub fn list_archives(data_dir: &Path) -> Vec<LocalArchiveRecord> {
    let store = load_store(data_dir);
    store
        .archives
        .into_iter()
        .filter(|a| Path::new(&a.source_path).exists())
        .collect()
}

pub fn import_path(data_dir: &Path, source: &Path, copy_in: bool) -> Result<LocalArchiveRecord, String> {
    if is_unc_network_path(source) {
        return Err("Network paths are not supported for local imports.".to_string());
    }
    let canonical = std::fs::canonicalize(source)
        .map_err(|_| "That comic archive or folder does not exist or cannot be accessed.".to_string())?;
    let canon_str = canonical.to_string_lossy();
    if is_unc_network_path(&canonical) || canon_str.starts_with(r"\\?\UNC\") {
        return Err("Network paths are not supported for local imports.".to_string());
    }
    let mut file_size = 0u64;
    if canonical.is_file() {
        if !is_supported_archive_file(&canonical) {
            return Err("Unsupported comic format (expected CBZ, ZIP, EPUB, or image folder)".to_string());
        }
        const MAX_ARCHIVE_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
        if let Ok(meta) = std::fs::metadata(&canonical) {
            file_size = meta.len();
            if file_size > MAX_ARCHIVE_FILE_BYTES {
                return Err("Comic archive exceeds the 2 GiB limit.".to_string());
            }
        }
    }
    let effective_copy_in = copy_in && canonical.is_file() && file_size <= MAX_COPY_IN_BYTES;
    let mut copied_dst: Option<PathBuf> = None;
    let target = if effective_copy_in {
        let dst_dir = archives_storage_dir(data_dir);
        std::fs::create_dir_all(&dst_dir).map_err(|e| format!("Create archives dir: {e}"))?;
        let raw_fname = canonical
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("comic.cbz");
        let safe_fname: String = raw_fname
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' '))
            .take(120)
            .collect();
        let safe_fname = if safe_fname.is_empty() { "comic.cbz" } else { safe_fname.as_str() };
        let dst = dst_dir.join(format!("{}-{}", pm_server::db::new_id(), safe_fname));
        std::fs::copy(&canonical, &dst).map_err(|e| format!("Copy archive: {e}"))?;
        copied_dst = Some(dst.clone());
        dst
    } else {
        canonical
    };

    let record = match make_record(&target, !effective_copy_in, None) {
        Ok(r) => r,
        Err(e) => {
            if let Some(dst) = copied_dst {
                let _ = std::fs::remove_file(&dst);
            }
            return Err(e);
        }
    };
    let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut store = try_load_store(data_dir)?;
    store.archives.retain(|a| a.source_path != record.source_path);
    store.archives.insert(0, record.clone());
    save_store(data_dir, &store)?;
    Ok(record)
}

pub fn library_folders(data_dir: &Path) -> Vec<String> {
    load_store(data_dir).library_folders
}

fn scan_folder_recursive(
    root: &Path,
    dir: &Path,
    depth: usize,
    found: &mut Vec<(PathBuf, Option<String>)>,
) {
    if depth > 4 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut has_images = false;
    let mut subdirs = Vec::new();
    for entry in entries.flatten() {
        if entry.file_type().is_ok_and(|ft| ft.is_symlink()) {
            continue;
        }
        let p = entry.path();
        if p.is_file() {
            if is_supported_archive_file(&p) {
                let series = dir
                    .strip_prefix(root)
                    .ok()
                    .and_then(|rel| rel.components().next())
                    .and_then(|c| c.as_os_str().to_str())
                    .map(ToString::to_string);
                found.push((p, series));
            } else if p.file_name().and_then(|n| n.to_str()).map(is_image_name).unwrap_or(false) {
                has_images = true;
            }
        } else if p.is_dir() {
            subdirs.push(p);
        }
    }
    if has_images && dir != root {
        let series = dir
            .parent()
            .and_then(|parent| parent.strip_prefix(root).ok())
            .and_then(|rel| rel.components().next())
            .and_then(|c| c.as_os_str().to_str())
            .map(ToString::to_string);
        found.push((dir.to_path_buf(), series));
    }
    for sub in subdirs {
        scan_folder_recursive(root, &sub, depth + 1, found);
    }
}

pub fn rescan_library_folders(data_dir: &Path) -> Result<LibraryScan, String> {
    let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut store = try_load_store(data_dir)?;
    let existing_paths: HashSet<String> = store
        .archives
        .iter()
        .map(|a| a.source_path.clone())
        .collect();
    let mut reachable_folders = HashSet::new();
    let mut added = 0usize;
    let mut failed = 0usize;

    for folder in store.library_folders.clone() {
        let root = PathBuf::from(&folder);
        if std::fs::read_dir(&root).is_err() {
            continue;
        }
        reachable_folders.insert(folder.clone());
        let mut found = Vec::new();
        scan_folder_recursive(&root, &root, 0, &mut found);
        for (item, series) in found {
            if store.archives.len() >= LIBRARY_ITEM_LIMIT {
                break;
            }
            let sp = item.to_string_lossy().to_string();
            if existing_paths.contains(&sp) {
                continue;
            }
            match make_record(&item, true, series) {
                Ok(mut rec) => {
                    rec.library_folder = Some(folder.clone());
                    store.archives.push(rec);
                    added += 1;
                }
                Err(_) => failed += 1,
            }
        }
    }

    let before = store.archives.len();
    let library_folders = &store.library_folders;
    store.archives.retain(|a| {
        let Some(folder) = &a.library_folder else {
            return true;
        };
        library_folders.contains(folder)
            && (!reachable_folders.contains(folder)
                || Path::new(&a.source_path).try_exists().unwrap_or(true))
    });
    let removed = before.saturating_sub(store.archives.len());
    save_store(data_dir, &store)?;
    Ok(LibraryScan {
        added,
        removed,
        failed,
    })
}

pub fn add_library_folder(data_dir: &Path, folder: String) -> Result<(Vec<String>, LibraryScan), String> {
    {
        let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut store = try_load_store(data_dir)?;
        if !store.library_folders.contains(&folder) {
            if store.library_folders.len() >= LIBRARY_FOLDER_LIMIT {
                return Err(format!("You can add up to {LIBRARY_FOLDER_LIMIT} library folders."));
            }
            store.library_folders.push(folder);
            save_store(data_dir, &store)?;
        }
    }
    let scan = rescan_library_folders(data_dir)?;
    Ok((library_folders(data_dir), scan))
}

pub fn remove_library_folder(data_dir: &Path, folder: &str) -> Result<(Vec<String>, LibraryScan), String> {
    {
        let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
        let mut store = try_load_store(data_dir)?;
        store.library_folders.retain(|f| f != folder);
        save_store(data_dir, &store)?;
    }
    let scan = rescan_library_folders(data_dir)?;
    Ok((library_folders(data_dir), scan))
}

pub fn read_archive_page(data_dir: &Path, id: &str, index: usize) -> Result<ArchivePagePayload, String> {
    let store = load_store(data_dir);
    let rec = store
        .archives
        .iter()
        .find(|a| a.id == id)
        .ok_or_else(|| "Archive not found".to_string())?;
    let pages = rec
        .pages
        .as_ref()
        .ok_or_else(|| "Archive index has no pages".to_string())?;
    let page_name = pages
        .get(index)
        .ok_or_else(|| format!("Page {index} out of range"))?;

    let mut bytes = Vec::new();
    if rec.is_folder {
        let dir = Path::new(&rec.source_path).canonicalize().map_err(|e| e.to_string())?;
        let page = dir.join(page_name).canonicalize().map_err(|e| e.to_string())?;
        if !page.starts_with(&dir) || !page.is_file() {
            return Err("Invalid comic page location".into());
        }
        std::fs::File::open(page).map_err(|e| e.to_string())?.take(MAX_PAGE_BYTES + 1)
            .read_to_end(&mut bytes).map_err(|e| format!("Read page failed: {e}"))?;
    } else {
        let file = std::fs::File::open(&rec.source_path)
            .map_err(|e| format!("Open archive failed: {e}"))?;
        let mut zip = zip::ZipArchive::new(file).map_err(|e| format!("Open zip failed: {e}"))?;
        let entry = zip
            .by_name(page_name)
            .map_err(|e| format!("Page entry missing: {e}"))?;
        entry
            .take(MAX_PAGE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("Read zip entry failed: {e}"))?;
    }
    if bytes.len() as u64 > MAX_PAGE_BYTES {
        return Err("The comic page exceeds the 32 MiB limit.".into());
    }
    if looks_like_markup_or_script(&bytes) || (bytes.len() >= 12 && sniff_image_mime(&bytes).is_none()) {
        return Err("Unsupported or unsafe comic page content.".into());
    }
    let detected_mime = sniff_image_mime(&bytes).unwrap_or_else(|| mime_for_name(page_name));

    Ok(ArchivePagePayload {
        bytes_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        mime: detected_mime.to_string(),
    })
}

pub fn remove_archive(data_dir: &Path, id: &str) -> Result<bool, String> {
    let _guard = store_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut store = try_load_store(data_dir)?;
    let Some(pos) = store.archives.iter().position(|a| a.id == id) else {
        return Ok(false);
    };
    let rec = store.archives.remove(pos);
    // Delete copied archive file/folder if it lives under our managed storage directory.
    if rec.linked != Some(true) {
        let managed = archives_storage_dir(data_dir);
        let p = PathBuf::from(&rec.source_path);
        let is_symlink = std::fs::symlink_metadata(&p)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(true);
        if !is_symlink {
            if let (Ok(canon_managed), Ok(canon_p)) = (std::fs::canonicalize(&managed), std::fs::canonicalize(&p)) {
                if canon_p.starts_with(&canon_managed) && canon_p != canon_managed {
                    if rec.is_folder || canon_p.is_dir() {
                        let _ = std::fs::remove_dir_all(&canon_p);
                    } else {
                        let _ = std::fs::remove_file(&canon_p);
                    }
                }
            }
        }
    }
    save_store(data_dir, &store)?;
    Ok(true)
}

#[cfg(test)]
mod migration_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn electron_archives_migrate_with_ids_pages_and_scope_intact() {
        let root = std::env::temp_dir().join(format!("pm-comic-upgrade-{}", pm_server::db::new_id()));
        let old = root.join("electron");
        let dest = root.join("tauri");
        let id = "e9c60176-aec6-4eda-8813-b66981a94408";
        let linked = root.join("linked");
        std::fs::create_dir_all(&linked).unwrap();
        std::fs::write(linked.join("0.png"), [1, 2, 3]).unwrap();
        for owner in ["anonymous", "account"] {
            let profile = old.join("local-archives").join(pm_server::legacy_profile::profile_key(owner));
            let comic = profile.join(id);
            std::fs::create_dir_all(&comic).unwrap();
            let mut manifest = json!({
                "id":id,"title":owner,"importedAt":"2026-12-06T00:00:00Z",
                "pages":["0.png"],"info":{"writer":"Fixture Writer"},"contentKey":"fixture-key"
            });
            if owner == "account" {
                manifest["source"] = json!({"kind":"folder","path":linked});
            } else {
                std::fs::write(comic.join("0.png"), [4, 5, 6]).unwrap();
            }
            std::fs::write(comic.join("manifest.json"), manifest.to_string()).unwrap();
        }
        import_electron_archives(&old, &dest, &["account".into()]).unwrap();
        let account = profile_dir(&dest, Some("account"));
        assert_eq!(list_archives(&dest)[0].title, "anonymous");
        assert_eq!(list_archives(&account)[0].title, "account");
        assert_eq!(list_archives(&account)[0].writer.as_deref(), Some("Fixture Writer"));
        assert_eq!(read_archive_page(&dest, id, 0).unwrap().bytes_base64, "BAUG");
        assert_eq!(read_archive_page(&account, id, 0).unwrap().bytes_base64, "AQID");
        rescan_library_folders(&account).unwrap();
        assert_eq!(list_archives(&account).len(), 1);
        import_electron_archives(&old, &dest, &["account".into()]).unwrap();
        assert_eq!(list_archives(&dest).len(), 1);
        assert!(old.is_dir());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn batch_4_epub_spine_folder_comicinfo_magic_bytes_and_rename_stable_key() {
        use std::io::Write;
        let root = std::env::temp_dir().join(format!("pm-comic-b4-{}", pm_server::db::new_id()));
        std::fs::create_dir_all(&root).unwrap();
        let png_bytes: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";

        // 1. Folder ComicInfo.xml + magic-byte filtering + rename-stable contentKey.
        let folder_a = root.join("vol-a");
        std::fs::create_dir_all(&folder_a).unwrap();
        std::fs::write(folder_a.join("01.png"), png_bytes).unwrap();
        std::fs::write(folder_a.join("fake.jpg"), b"<svg><script>alert(1)</script></svg>").unwrap();
        std::fs::write(
            folder_a.join("ComicInfo.xml"),
            "<ComicInfo><Series>Dungeon Meshi</Series><Number>1</Number><Writer>Ryoko Kui</Writer><Summary>Cooking monsters</Summary><Genre>Fantasy</Genre></ComicInfo>",
        )
        .unwrap();
        let rec_a = make_record(&folder_a, true, None).expect("folder record");
        assert_eq!(rec_a.title, "Dungeon Meshi #1");
        assert_eq!(rec_a.writer.as_deref(), Some("Ryoko Kui"));
        assert_eq!(rec_a.summary.as_deref(), Some("Cooking monsters"));
        assert_eq!(rec_a.genre.as_deref(), Some("Fantasy"));
        assert_eq!(rec_a.page_count, 1, "disguised SVG fake.jpg must be filtered out");

        let folder_b = root.join("vol-renamed");
        std::fs::rename(&folder_a, &folder_b).unwrap();
        let rec_b = make_record(&folder_b, true, None).expect("renamed folder record");
        assert_eq!(rec_a.content_key, rec_b.content_key, "contentKey must survive folder rename");

        // 2. EPUB OPF spine reading order (z_first.png referenced before a_second.png).
        let epub_path = root.join("spine.epub");
        {
            let f = std::fs::File::create(&epub_path).unwrap();
            let mut zw = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("META-INF/container.xml", opts).unwrap();
            zw.write_all(br#"<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>"#).unwrap();
            zw.start_file("OEBPS/content.opf", opts).unwrap();
            zw.write_all(br#"<package><manifest>
                <item id="p1" href="text/p1.xhtml"/>
                <item id="p2" href="text/p2.xhtml"/>
            </manifest><spine>
                <itemref idref="p1"/>
                <itemref idref="p2"/>
            </spine></package>"#).unwrap();
            zw.start_file("OEBPS/text/p1.xhtml", opts).unwrap();
            zw.write_all(br#"<html><body><img src="../images/z_first.png"/></body></html>"#).unwrap();
            zw.start_file("OEBPS/text/p2.xhtml", opts).unwrap();
            zw.write_all(br#"<html><body><img src="../images/a_second.png"/></body></html>"#).unwrap();
            zw.start_file("OEBPS/images/a_second.png", opts).unwrap();
            zw.write_all(png_bytes).unwrap();
            zw.start_file("OEBPS/images/z_first.png", opts).unwrap();
            zw.write_all(png_bytes).unwrap();
            zw.finish().unwrap();
        }
        let epub_rec = make_record(&epub_path, true, None).expect("epub record");
        assert_eq!(
            epub_rec.pages.as_deref(),
            Some(&[
                "OEBPS/images/z_first.png".to_string(),
                "OEBPS/images/a_second.png".to_string()
            ][..]),
            "EPUB pages must follow OPF spine order rather than filename sort"
        );

        let epub_renamed = root.join("renamed-spine.epub");
        std::fs::copy(&epub_path, &epub_renamed).unwrap();
        let epub_rec2 = make_record(&epub_renamed, true, None).expect("renamed epub");
        assert_eq!(epub_rec.content_key, epub_rec2.content_key, "contentKey must be rename-stable");

        let _ = std::fs::remove_dir_all(root);
    }
}
