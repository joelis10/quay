//! The `quay-media` URI scheme: streams attachment images to the webview.
//!
//! `/attachment/<id>` with a digits-only id. Only attachments that are in the
//! local cache are served, so the webview can't make Quay fetch arbitrary
//! Jira ids. Downloads go through the signed-in Jira client (and its rate
//! limiter), are capped at 25 MB, are bounded to a few at once, are
//! deduplicated per id, and are cached on disk under the app cache directory
//! with oldest-first eviction. Only raster images are served, verified by
//! sniffing magic bytes.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use quay_jira::media::sniff_image;
use quay_jira::{JiraClient, JiraError, MAX_ATTACHMENT_BYTES};
use tauri::http::header::{self, HeaderValue};
use tauri::http::{Method, Request, Response, StatusCode};
use tauri::{AppHandle, Manager};
use tokio::sync::{Mutex, Semaphore};

use crate::state::AppState;

/// Total size of the on-disk attachment cache before oldest files go.
const CACHE_CAP_BYTES: u64 = 256 * 1024 * 1024;
/// Concurrent attachment downloads.
const MAX_CONCURRENT_DOWNLOADS: usize = 4;

static NEXT_TMP: AtomicU64 = AtomicU64::new(0);

/// Parses `/attachment/<id>` where `<id>` is digits only.
#[must_use]
pub fn parse_media_path(path: &str) -> Option<String> {
    let rest = path.strip_prefix('/').unwrap_or(path);
    // `convertFileSrc` percent-encodes its whole argument, so the webview
    // asks for `/attachment%2F123`.
    let (kind, id) =
        rest.split_once('/').or_else(|| rest.split_once("%2F").or_else(|| rest.split_once("%2f")))?;
    if kind != "attachment" {
        return None;
    }
    if id.is_empty() || id.len() > 20 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(id.to_owned())
}

/// Errors serving a media request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaError {
    NotFound,
    Unauthorized,
    TooLarge,
    Unsupported,
    Upstream,
    Unavailable,
}

impl MediaError {
    #[must_use]
    pub fn status(self) -> StatusCode {
        match self {
            Self::NotFound => StatusCode::NOT_FOUND,
            Self::Unauthorized => StatusCode::FORBIDDEN,
            Self::TooLarge => StatusCode::PAYLOAD_TOO_LARGE,
            Self::Unsupported => StatusCode::UNSUPPORTED_MEDIA_TYPE,
            Self::Upstream => StatusCode::BAD_GATEWAY,
            Self::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
        }
    }
}

/// An image ready to serve.
#[derive(Debug)]
pub struct LoadedImage {
    pub bytes: Arc<Vec<u8>>,
    pub mime: &'static str,
}

/// Disk cache with bounded downloads and per-id deduplication.
#[derive(Debug)]
pub struct MediaCache {
    dir: PathBuf,
    cap: u64,
    slots: Arc<Semaphore>,
    inflight: StdMutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl MediaCache {
    #[must_use]
    pub fn new(dir: PathBuf) -> Self {
        Self::with_cap(dir, CACHE_CAP_BYTES)
    }

    pub(crate) fn with_cap(dir: PathBuf, cap: u64) -> Self {
        Self {
            dir,
            cap,
            slots: Arc::new(Semaphore::new(MAX_CONCURRENT_DOWNLOADS)),
            inflight: StdMutex::new(HashMap::new()),
        }
    }

    #[must_use]
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn slot(&self, id: &str) -> Arc<Mutex<()>> {
        let mut map = self.inflight.lock().unwrap_or_else(PoisonError::into_inner);
        Arc::clone(map.entry(id.to_owned()).or_insert_with(|| Arc::new(Mutex::new(()))))
    }

    fn release(&self, id: &str, slot: &Arc<Mutex<()>>) {
        let mut map = self.inflight.lock().unwrap_or_else(PoisonError::into_inner);
        if map.get(id).is_some_and(|current| Arc::ptr_eq(current, slot)) {
            map.remove(id);
        }
    }

    /// Returns the cached image for `id`, or calls `fetch` once (joined by
    /// any simultaneous callers for the same id), verifies it is a raster
    /// image, writes it to disk and returns it.
    pub async fn cached_or_fetch<F, Fut>(&self, id: &str, fetch: F) -> Result<LoadedImage, MediaError>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Vec<u8>, MediaError>>,
    {
        let slot = self.slot(id);
        let result = {
            let _guard = slot.lock().await;
            if let Some(bytes) = read_cached(&self.dir, id).await {
                sniff_image(&bytes).map_or(Err(MediaError::Unsupported), |(mime, _)| {
                    Ok(LoadedImage { bytes: Arc::new(bytes), mime })
                })
            } else {
                let permit = self.slots.acquire().await.map_err(|_| MediaError::Unavailable)?;
                let fetched = fetch().await;
                drop(permit);
                match fetched {
                    Ok(bytes) => match sniff_image(&bytes) {
                        Some((mime, _)) => {
                            let dir = self.dir.clone();
                            let cap = self.cap;
                            let key = id.to_owned();
                            let to_write = bytes.clone();
                            let _ = tokio::task::spawn_blocking(move || {
                                write_cached(&dir, cap, &key, &to_write);
                            })
                            .await;
                            Ok(LoadedImage { bytes: Arc::new(bytes), mime })
                        }
                        None => Err(MediaError::Unsupported),
                    },
                    Err(e) => Err(e),
                }
            }
        };
        self.release(id, &slot);
        result
    }
}

async fn read_cached(dir: &Path, id: &str) -> Option<Vec<u8>> {
    let dir = dir.to_owned();
    let id = id.to_owned();
    tokio::task::spawn_blocking(move || read_from(&dir, &id)).await.ok().flatten()
}

fn read_from(dir: &Path, id: &str) -> Option<Vec<u8>> {
    let path = dir.join(id);
    let bytes = std::fs::read(&path).ok()?;
    if bytes.len() > MAX_ATTACHMENT_BYTES || sniff_image(&bytes).is_none() {
        let _ = std::fs::remove_file(&path);
        return None;
    }
    Some(bytes)
}

fn write_cached(dir: &Path, cap: u64, id: &str, bytes: &[u8]) {
    if std::fs::create_dir_all(dir).is_err() {
        return;
    }
    let counter = NEXT_TMP.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!(".{id}.{}.{counter}.tmp", std::process::id()));
    if std::fs::write(&tmp, bytes).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return;
    }
    if std::fs::rename(&tmp, dir.join(id)).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return;
    }
    evict(dir, cap, id);
}

/// Removes the oldest cached files until the directory is under `cap`,
/// never removing `keep` (the file just written).
fn evict(dir: &Path, cap: u64, keep: &str) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<(SystemTime, u64, PathBuf)> = Vec::new();
    let mut total = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else { continue };
        if name.starts_with('.') || !name.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let len = meta.len();
        total = total.saturating_add(len);
        let modified = meta.modified().unwrap_or(UNIX_EPOCH);
        files.push((modified, len, path));
    }
    if total <= cap {
        return;
    }
    files.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.2.cmp(&b.2)));
    for (_, len, path) in files {
        if total <= cap {
            break;
        }
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
        if name == keep {
            continue;
        }
        if std::fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(len);
        }
    }
}

fn map_jira_error(error: JiraError) -> MediaError {
    match error {
        JiraError::NotFound => MediaError::NotFound,
        JiraError::Auth => MediaError::Unauthorized,
        JiraError::TooLarge => MediaError::TooLarge,
        _ => MediaError::Upstream,
    }
}

fn error_response(status: StatusCode) -> Response<Vec<u8>> {
    let mut response = Response::new(Vec::new());
    *response.status_mut() = status;
    response.headers_mut().insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    response
}

fn image_response(mime: &'static str, bytes: &[u8]) -> Response<Vec<u8>> {
    let len = bytes.len();
    let mut response = Response::new(bytes.to_vec());
    *response.status_mut() = StatusCode::OK;
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    if let Ok(length) = HeaderValue::from_str(&len.to_string()) {
        headers.insert(header::CONTENT_LENGTH, length);
    }
    headers.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    headers.insert("content-security-policy", HeaderValue::from_static("default-src 'none'"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=31536000, immutable"));
    response
}

async fn fetch_from_jira(client: &JiraClient, id: &str) -> Result<Vec<u8>, MediaError> {
    match client.attachment_content(id).await {
        Ok((bytes, _)) => Ok(bytes),
        Err(e) => Err(map_jira_error(e)),
    }
}

/// Handles one `quay-media` request.
pub async fn handle_request(app: &AppHandle, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    if request.method() != Method::GET && request.method() != Method::HEAD {
        return error_response(StatusCode::METHOD_NOT_ALLOWED);
    }
    let Some(id) = parse_media_path(request.uri().path()) else {
        return error_response(StatusCode::BAD_REQUEST);
    };
    let Some(state) = app.try_state::<AppState>() else {
        return error_response(StatusCode::SERVICE_UNAVAILABLE);
    };
    let Some(cache) = app.try_state::<Arc<MediaCache>>() else {
        return error_response(StatusCode::SERVICE_UNAVAILABLE);
    };
    let cache = Arc::clone(cache.inner());

    let lookup_id = id.clone();
    let known = state.db(move |s| s.attachment(&lookup_id)).await;
    match known {
        Ok(Some(_)) => {}
        Ok(None) => return error_response(StatusCode::NOT_FOUND),
        Err(_) => return error_response(StatusCode::INTERNAL_SERVER_ERROR),
    }

    let state_ref = state.inner();
    let result = cache
        .cached_or_fetch(&id, || async {
            let (_, client) = state_ref.live_session().await.map_err(|_| MediaError::Unavailable)?;
            fetch_from_jira(&client, &id).await
        })
        .await;

    match result {
        Ok(image) => image_response(image.mime, &image.bytes),
        Err(e) => error_response(e.status()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let counter = NEXT_TMP.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("quay-media-test-{name}-{}-{counter}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    const PNG: &[u8] = &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];

    #[test]
    fn parses_only_digit_attachment_paths() {
        assert_eq!(parse_media_path("/attachment/12345"), Some("12345".into()));
        assert_eq!(parse_media_path("attachment/9"), Some("9".into()));
        assert_eq!(parse_media_path("/attachment%2F12345"), Some("12345".into()));
        assert_eq!(parse_media_path("/attachment%2f7"), Some("7".into()));
        assert_eq!(parse_media_path("/attachment%2F12%2F3"), None);
        assert_eq!(parse_media_path("/attachment/"), None);
        assert_eq!(parse_media_path("/attachment/12a"), None);
        assert_eq!(parse_media_path("/attachment/123/extra"), None);
        assert_eq!(parse_media_path("/attachment/../123"), None);
        assert_eq!(parse_media_path("/attachment/-1"), None);
        assert_eq!(parse_media_path("/other/123"), None);
        assert_eq!(parse_media_path("/attachment/123456789012345678901"), None);
        assert_eq!(parse_media_path(""), None);
    }

    #[test]
    fn sniffs_raster_images_and_rejects_svg_and_html() {
        assert_eq!(sniff_image(PNG).unwrap().0, "image/png");
        assert_eq!(sniff_image(&[0xff, 0xd8, 0xff, 0xe0]).unwrap().0, "image/jpeg");
        assert_eq!(sniff_image(b"GIF89a......").unwrap().0, "image/gif");
        assert_eq!(sniff_image(b"RIFF\x00\x00\x00\x00WEBPVP8 ").unwrap().0, "image/webp");
        assert_eq!(sniff_image(b"BM......").unwrap().0, "image/bmp");
        let mut avif = vec![0, 0, 0, 24];
        avif.extend_from_slice(b"ftypavif\x00\x00\x00\x00mif1miaf");
        assert_eq!(sniff_image(&avif).unwrap().0, "image/avif");
        let mut heif = vec![0, 0, 0, 24];
        heif.extend_from_slice(b"ftypmif1\x00\x00\x00\x00avifmif1");
        assert_eq!(sniff_image(&heif).unwrap().0, "image/avif");
        assert!(sniff_image(b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>").is_none());
        assert!(sniff_image(b"<!doctype html><html></html>").is_none());
        assert!(sniff_image(b"").is_none());
        assert!(sniff_image(b"<html><script>alert(1)</script></html>").is_none());
    }

    #[test]
    fn cache_reads_writes_and_evicts_oldest_first() {
        let dir = temp_dir("evict");
        // Three 16-byte images with a cap of 33 bytes: only the two newest fit.
        let a = [PNG, &[1, 2, 3, 4]].concat();
        let b = [PNG, &[5, 6, 7, 8]].concat();
        let c = [PNG, &[9, 10, 11, 12]].concat();
        assert_eq!((a.len(), b.len(), c.len()), (16, 16, 16));
        write_cached(&dir, 33, "1", &a);
        std::thread::sleep(std::time::Duration::from_millis(15));
        write_cached(&dir, 33, "2", &b);
        std::thread::sleep(std::time::Duration::from_millis(15));
        write_cached(&dir, 33, "3", &c);
        assert!(read_from(&dir, "1").is_none());
        assert_eq!(read_from(&dir, "2").unwrap(), b);
        assert_eq!(read_from(&dir, "3").unwrap(), c);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn rejects_cached_svg() {
        let dir = temp_dir("svg");
        std::fs::write(dir.join("5"), b"<svg></svg>").unwrap();
        assert!(read_from(&dir, "5").is_none());
        assert!(!dir.join("5").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn deduplicates_simultaneous_downloads() {
        use std::sync::atomic::AtomicUsize;
        let dir = temp_dir("dedupe");
        let cache = Arc::new(MediaCache::with_cap(dir.clone(), 1024 * 1024));
        let calls = Arc::new(AtomicUsize::new(0));
        let mut tasks = Vec::new();
        for _ in 0..3 {
            let cache = Arc::clone(&cache);
            let calls = Arc::clone(&calls);
            tasks.push(tokio::spawn(async move {
                cache
                    .cached_or_fetch("42", || async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                        Ok(PNG.to_vec())
                    })
                    .await
            }));
        }
        for task in tasks {
            let loaded = task.await.unwrap().unwrap();
            assert_eq!(loaded.mime, "image/png");
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(dir.join("42").exists());
        let _ = std::fs::remove_dir_all(dir);
    }
}
