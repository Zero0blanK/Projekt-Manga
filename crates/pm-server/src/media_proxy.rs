//! HLS playlist rewriting, SRT/ASS→WebVTT subtitle conversion, and safe Content-Type allowlist
//! matching `apps/server/src/services/mediaProxy.service.ts`.

use std::collections::HashMap;
use std::time::Instant;
use url::Url;

#[derive(Clone)]
pub(crate) struct MediaTicketAudioTrack {
    pub url: String,
    pub lang: String,
    pub headers: HashMap<String, String>,
}

#[derive(Clone)]
pub(crate) struct MediaTicket {
    pub url: String,
    pub kind: MediaTicketKind,
    pub headers: HashMap<String, String>,
    pub audio_tracks: Vec<MediaTicketAudioTrack>,
    pub created_at: Instant,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum MediaTicketKind {
    Stream,
    Subtitle,
}

pub fn is_hls_playlist(prefix: &[u8]) -> bool {
    let text = std::str::from_utf8(prefix).unwrap_or("");
    let cleaned = text.trim_start_matches('\u{feff}').trim_start();
    cleaned.starts_with("#EXTM3U")
}

/// Rewrites every segment URL, sub-playlist URL, and `URI="..."` attribute inside an HLS
/// playlist to `/api/source/media-proxy?t=<new_token>`, resolving relative paths against `base_url`.
pub fn rewrite_hls_playlist<F>(text: &str, base_url: &Url, mut issue_ticket: F) -> String
where
    F: FnMut(String) -> String,
{
    let mut resolve_and_proxy = |raw_uri: &str| -> String {
        let trimmed = raw_uri.trim();
        if trimmed.is_empty() {
            return raw_uri.to_string();
        }
        let Ok(abs) = base_url.join(trimmed) else {
            return raw_uri.to_string();
        };
        if !matches!(abs.scheme(), "http" | "https") {
            return raw_uri.to_string();
        }
        let token = issue_ticket(abs.to_string());
        format!("/api/source/media-proxy?t={token}")
    };

    let mut out = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            out.push(line.to_string());
            continue;
        }
        if trimmed.starts_with('#') {
            if line.contains("URI=\"") {
                out.push(rewrite_uri_attributes(line, &mut resolve_and_proxy));
            } else {
                out.push(line.to_string());
            }
        } else {
            out.push(resolve_and_proxy(trimmed));
        }
    }
    out.join("\n")
}

fn rewrite_uri_attributes<F>(line: &str, resolve: &mut F) -> String
where
    F: FnMut(&str) -> String,
{
    let mut out = String::with_capacity(line.len() + 64);
    let mut rest = line;
    while let Some(idx) = rest.find("URI=\"") {
        out.push_str(&rest[..idx + 5]);
        let after = &rest[idx + 5..];
        if let Some(end_q) = after.find('"') {
            let uri = &after[..end_q];
            out.push_str(&resolve(uri));
            out.push('"');
            rest = &after[end_q + 1..];
        } else {
            out.push_str(after);
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    out
}

fn format_ass_timestamp(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let mut parts = trimmed.split(':');
    let h = parts.next()?.parse::<u32>().ok()?;
    let m = parts.next()?;
    let sec_frac = parts.next()?;
    if parts.next().is_some() || m.len() != 2 {
        return None;
    }
    let (s, frac) = match sec_frac.split_once('.') {
        Some((s, f)) => (s, f),
        None => (sec_frac, "0"),
    };
    if s.len() != 2 {
        return None;
    }
    let mut ms = frac.chars().take(3).collect::<String>();
    while ms.len() < 3 {
        ms.push('0');
    }
    Some(format!("{h:02}:{m}:{s}.{ms}"))
}

fn strip_ass_tags(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_brace = false;
    for ch in raw.chars() {
        if ch == '{' {
            in_brace = true;
            continue;
        }
        if ch == '}' {
            in_brace = false;
            continue;
        }
        if !in_brace {
            out.push(ch);
        }
    }
    out.replace("\\N", "\n")
        .replace("\\n", "\n")
        .replace("\\h", " ")
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn ass_to_webvtt(body: &str) -> String {
    let has_events = body
        .lines()
        .any(|l| l.trim().eq_ignore_ascii_case("[events]"));
    let mut in_events = !has_events;
    let mut start_idx = 1usize;
    let mut end_idx = 2usize;
    let mut text_idx = 9usize;
    let mut field_count = 10usize;
    let mut cues: Vec<(String, String, String)> = Vec::new();

    for raw_line in body.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_events = line.eq_ignore_ascii_case("[events]");
            continue;
        }
        if !in_events {
            continue;
        }
        let lower = line.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("format:") {
            let cols: Vec<&str> = rest.split(',').map(str::trim).collect();
            if let (Some(s), Some(e), Some(t)) = (
                cols.iter().position(|c| *c == "start"),
                cols.iter().position(|c| *c == "end"),
                cols.iter().position(|c| *c == "text"),
            ) {
                start_idx = s;
                end_idx = e;
                text_idx = t;
                field_count = cols.len();
            }
            continue;
        }
        if !lower.starts_with("dialogue:") {
            continue;
        }
        let rest = &line[9..];
        let mut parts: Vec<&str> = Vec::with_capacity(field_count);
        let mut cursor = 0usize;
        for _ in 0..field_count.saturating_sub(1) {
            match rest[cursor..].find(',') {
                Some(rel) => {
                    parts.push(&rest[cursor..cursor + rel]);
                    cursor += rel + 1;
                }
                None => break,
            }
        }
        parts.push(&rest[cursor..]);
        if parts.len() <= start_idx.max(end_idx).max(text_idx) {
            continue;
        }
        let (Some(start), Some(end)) = (
            format_ass_timestamp(parts[start_idx]),
            format_ass_timestamp(parts[end_idx]),
        ) else {
            continue;
        };
        let text = strip_ass_tags(parts[text_idx]);
        if !text.is_empty() {
            cues.push((start, end, text));
        }
    }

    cues.sort_by(|a, b| a.0.cmp(&b.0));
    if cues.is_empty() {
        return "WEBVTT\n".to_string();
    }
    let body_str = cues
        .into_iter()
        .map(|(s, e, t)| format!("{s} --> {e}\n{t}"))
        .collect::<Vec<_>>()
        .join("\n\n");
    format!("WEBVTT\n\n{body_str}\n")
}

/// Converts WebVTT, SRT, or ASS/SSA subtitle text to WebVTT.
pub fn to_webvtt(raw: &str) -> String {
    let body = raw
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    if body.starts_with("WEBVTT") {
        return body;
    }
    let is_ass = body.lines().any(|l| {
        let t = l.trim();
        t.eq_ignore_ascii_case("[script info]")
            || t.eq_ignore_ascii_case("[events]")
            || t.to_ascii_lowercase().starts_with("dialogue:")
    });
    if is_ass {
        return ass_to_webvtt(&body);
    }
    // SRT: replace comma decimal separator in timestamp lines `HH:MM:SS,mmm --> HH:MM:SS,mmm`.
    let converted = body
        .lines()
        .map(|line| {
            if line.contains("-->") {
                line.replace(',', ".")
            } else {
                line.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    format!("WEBVTT\n\n{converted}")
}

/// Allowlists safe media MIME types; falls back to `application/octet-stream` to prevent XSS.
pub fn safe_media_content_type(raw: Option<&str>) -> &'static str {
    let ct = raw
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match ct.as_str() {
        "video/mp4" | "application/mp4" => "video/mp4",
        "video/webm" => "video/webm",
        "video/mp2t" => "video/mp2t",
        "video/x-matroska" => "video/x-matroska",
        "audio/mp4" => "audio/mp4",
        "audio/mpeg" => "audio/mpeg",
        "audio/aac" => "audio/aac",
        "audio/webm" => "audio/webm",
        "application/vnd.apple.mpegurl" | "application/x-mpegurl" => {
            "application/vnd.apple.mpegurl"
        }
        "text/vtt" => "text/vtt; charset=utf-8",
        _ => "application/octet-stream",
    }
}
