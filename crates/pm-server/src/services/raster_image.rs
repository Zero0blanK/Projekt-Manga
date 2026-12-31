//! Validates image bytes before serving them from the desktop application origin.

use axum::body::{Body, Bytes};
use axum::http::{header, HeaderMap, HeaderValue};
use axum::response::{IntoResponse, Response};
use futures_util::stream::{self, StreamExt};
use std::path::Path;
use tokio::io::AsyncReadExt;

pub(crate) const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const SIGNATURE_BYTES: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RasterKind {
    Jpeg,
    Png,
    Gif,
    Webp,
    Avif,
    Ico,
}

impl RasterKind {
    pub(crate) fn mime(self) -> &'static str {
        match self {
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
            Self::Gif => "image/gif",
            Self::Webp => "image/webp",
            Self::Avif => "image/avif",
            Self::Ico => "image/x-icon",
        }
    }

    pub(crate) fn extension(self) -> &'static str {
        match self {
            Self::Jpeg => "jpg",
            Self::Png => "png",
            Self::Gif => "gif",
            Self::Webp => "webp",
            Self::Avif => "avif",
            Self::Ico => "ico",
        }
    }

    fn detect(bytes: &[u8]) -> Option<Self> {
        if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
            Some(Self::Jpeg)
        } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            Some(Self::Png)
        } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
            Some(Self::Gif)
        } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
            Some(Self::Webp)
        } else if bytes.starts_with(&[0x00, 0x00, 0x01, 0x00]) {
            Some(Self::Ico)
        } else if bytes.len() >= 16 && bytes.get(4..8) == Some(b"ftyp") {
            // The first brand follows the box type. The next four bytes are the version,
            // followed by four-byte compatible brands.
            let major = &bytes[8..12];
            let compatible = &bytes[16..bytes.len().min(SIGNATURE_BYTES)];
            std::iter::once(major)
                .chain(compatible.chunks_exact(4))
                .any(|brand| brand == b"avif" || brand == b"avis")
                .then_some(Self::Avif)
        } else {
            None
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RasterError {
    TooLarge,
    Unsupported,
    ReadFailed,
}

pub(crate) struct RasterImage {
    pub(crate) kind: RasterKind,
    pub(crate) bytes: Vec<u8>,
}

impl RasterImage {
    pub(crate) fn from_bytes(bytes: Vec<u8>, limit: usize) -> Result<Self, RasterError> {
        if bytes.len() > limit {
            return Err(RasterError::TooLarge);
        }
        let kind = RasterKind::detect(&bytes).ok_or(RasterError::Unsupported)?;
        Ok(Self { kind, bytes })
    }

    pub(crate) async fn read_response(
        mut response: reqwest::Response,
        limit: usize,
    ) -> Result<Self, RasterError> {
        if response
            .content_length()
            .is_some_and(|length| length > limit as u64)
        {
            return Err(RasterError::TooLarge);
        }
        let mut bytes = Vec::new();
        let mut kind = None;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| RasterError::ReadFailed)?
        {
            if chunk.len() > limit - bytes.len() {
                return Err(RasterError::TooLarge);
            }
            bytes.extend_from_slice(&chunk);
            if kind.is_none() && bytes.len() >= SIGNATURE_BYTES {
                kind = Some(RasterKind::detect(&bytes).ok_or(RasterError::Unsupported)?);
            }
        }
        let kind = kind
            .or_else(|| RasterKind::detect(&bytes))
            .ok_or(RasterError::Unsupported)?;
        Ok(Self { kind, bytes })
    }

    pub(crate) async fn read_file_in_dir(
        base_dir: &Path,
        path: &Path,
        limit: usize,
    ) -> Result<Self, RasterError> {
        let canonical_base = tokio::fs::canonicalize(base_dir)
            .await
            .map_err(|_| RasterError::ReadFailed)?;
        let canonical_path = tokio::fs::canonicalize(path)
            .await
            .map_err(|_| RasterError::ReadFailed)?;
        if !canonical_path.starts_with(&canonical_base) {
            return Err(RasterError::ReadFailed);
        }
        let file = tokio::fs::File::open(&canonical_path)
            .await
            .map_err(|_| RasterError::ReadFailed)?;
        let mut bytes = Vec::new();
        file.take(limit.saturating_add(1) as u64)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| RasterError::ReadFailed)?;
        Self::from_bytes(bytes, limit)
    }

    pub(crate) fn into_response(self, cache_control: &'static str) -> Response {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static(self.kind.mime()),
        );
        headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(cache_control),
        );
        secure_image_headers(&mut headers);
        (headers, self.bytes).into_response()
    }

    /// Sniffs the first 32 magic bytes, validates format & Content-Length cap, then streams
    /// the remaining chunks directly to the client with real-time delivery and Content-Length.
    pub(crate) async fn stream_response(
        mut response: reqwest::Response,
        limit: usize,
        cache_control: &'static str,
    ) -> Result<Response, RasterError> {
        let declared_len = response.content_length();
        if declared_len.is_some_and(|length| length > limit as u64) {
            return Err(RasterError::TooLarge);
        }
        let mut head = Vec::with_capacity(SIGNATURE_BYTES.min(limit));
        while head.len() < SIGNATURE_BYTES {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    if chunk.len() > limit - head.len() {
                        return Err(RasterError::TooLarge);
                    }
                    head.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(_) => return Err(RasterError::ReadFailed),
            }
        }
        let kind = RasterKind::detect(&head).ok_or(RasterError::Unsupported)?;

        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(kind.mime()));
        headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(cache_control),
        );
        if let Some(len) = declared_len {
            if let Ok(val) = HeaderValue::from_str(&len.to_string()) {
                headers.insert(header::CONTENT_LENGTH, val);
            }
        }
        secure_image_headers(&mut headers);

        let head_len = head.len();
        let initial = stream::once(async move { Ok::<Bytes, std::io::Error>(Bytes::from(head)) });
        let rest = stream::unfold(
            (response, head_len, limit, false),
            |(mut resp, mut sent, max_bytes, errored)| async move {
                if errored {
                    return None;
                }
                match resp.chunk().await {
                    Ok(Some(chunk)) => {
                        if chunk.len() > max_bytes.saturating_sub(sent) {
                            return Some((
                                Err(std::io::Error::new(
                                    std::io::ErrorKind::InvalidData,
                                    "Upstream image exceeded size limit",
                                )),
                                (resp, max_bytes, max_bytes, true),
                            ));
                        }
                        sent += chunk.len();
                        Some((Ok(chunk), (resp, sent, max_bytes, false)))
                    }
                    Ok(None) => None,
                    Err(e) => Some((
                        Err(std::io::Error::other(e.to_string())),
                        (resp, sent, max_bytes, true),
                    )),
                }
            },
        );
        let body = Body::from_stream(initial.chain(rest));
        Ok((headers, body).into_response())
    }
}

pub(crate) fn secure_image_headers(headers: &mut HeaderMap) {
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    // A known single-pixel GIF. Content-Type in the test fixture deliberately disagrees.
    const GIF: &[u8] = b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;";

    async fn chunked_response(content: &[u8]) -> reqwest::Response {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let content = content.to_vec();
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(socket);
            loop {
                let mut line = String::new();
                if socket.read_line(&mut line).await.unwrap() == 0 || line == "\r\n" {
                    break;
                }
            }
            let socket = socket.get_mut();
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n")
                .await
                .unwrap();
            for piece in content.chunks(11) {
                socket
                    .write_all(format!("{:x}\r\n", piece.len()).as_bytes())
                    .await
                    .unwrap();
                socket.write_all(piece).await.unwrap();
                socket.write_all(b"\r\n").await.unwrap();
            }
            socket.write_all(b"0\r\n\r\n").await.unwrap();
        });
        let response = reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .unwrap()
            .get(format!("http://{address}/fixture"))
            .send()
            .await
            .unwrap();
        server.await.unwrap();
        response
    }

    #[tokio::test]
    async fn raster_response_is_typed_from_content_and_sandboxed() {
        let image = RasterImage::read_response(chunked_response(GIF).await, GIF.len())
            .await
            .unwrap();
        assert_eq!(image.bytes, GIF);
        assert_eq!(image.kind, RasterKind::Gif);
        assert_eq!(image.kind.extension(), "gif");
        let response = image.into_response("private, no-store");
        assert_eq!(response.headers()[header::CONTENT_TYPE], "image/gif");
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "private, no-store"
        );
        assert_eq!(
            response.headers()[header::X_CONTENT_TYPE_OPTIONS],
            "nosniff"
        );
        assert_eq!(
            response.headers()[header::CONTENT_SECURITY_POLICY],
            "default-src 'none'; sandbox"
        );
    }

    #[tokio::test]
    async fn non_raster_and_oversized_chunked_bodies_are_refused() {
        let result = RasterImage::read_response(
            chunked_response(b"<html>Fixture document</html>").await,
            MAX_IMAGE_BYTES,
        )
        .await;
        assert!(matches!(result, Err(RasterError::Unsupported)));

        let response = chunked_response(GIF).await;
        assert_eq!(response.content_length(), None);
        let result = RasterImage::read_response(response, GIF.len() - 1).await;
        assert!(matches!(result, Err(RasterError::TooLarge)));
    }

    #[tokio::test]
    async fn streamed_raster_response_validates_head_and_streams_all_bytes() {
        let streamed = RasterImage::stream_response(
            chunked_response(GIF).await,
            GIF.len(),
            "public, max-age=86400",
        )
        .await
        .unwrap();
        assert_eq!(streamed.headers()[header::CONTENT_TYPE], "image/gif");
        assert_eq!(
            streamed.headers()[header::CACHE_CONTROL],
            "public, max-age=86400"
        );
        assert_eq!(
            streamed.headers()[header::X_CONTENT_TYPE_OPTIONS],
            "nosniff"
        );
        assert_eq!(
            streamed.headers()[header::CONTENT_SECURITY_POLICY],
            "default-src 'none'; sandbox"
        );
        let collected = axum::body::to_bytes(streamed.into_body(), GIF.len() + 16)
            .await
            .unwrap();
        assert_eq!(collected.as_ref(), GIF);

        let rejected = RasterImage::stream_response(
            chunked_response(b"<html>not an image</html>").await,
            MAX_IMAGE_BYTES,
            "private, no-store",
        )
        .await;
        assert!(matches!(rejected, Err(RasterError::Unsupported)));
    }

    #[test]
    fn raster_signatures_allow_supported_formats_only() {
        for (signature, kind) in [
            (b"\xff\xd8\xff".as_slice(), RasterKind::Jpeg),
            (b"\x89PNG\r\n\x1a\n".as_slice(), RasterKind::Png),
            (b"GIF87a".as_slice(), RasterKind::Gif),
            (b"RIFF\0\0\0\0WEBP".as_slice(), RasterKind::Webp),
            (b"\x00\x00\x01\x00".as_slice(), RasterKind::Ico),
            (
                b"\0\0\0\x14ftypmif1\0\0\0\0avif".as_slice(),
                RasterKind::Avif,
            ),
        ] {
            assert_eq!(RasterKind::detect(signature), Some(kind));
        }
        assert_eq!(RasterKind::detect(b"<svg/>"), None);
        assert_eq!(RasterKind::detect(b"\0\0\0\x14ftypisomavifmp42"), None);
    }
}
