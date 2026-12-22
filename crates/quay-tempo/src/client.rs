//! HTTP client for Tempo v4: worklogs are fetched, and new ones are created.
//! Nothing here updates or deletes a worklog.

use std::sync::Arc;
use std::time::Duration;

use quay_core::Worklog;
use reqwest::StatusCode;
use reqwest::header::{ACCEPT, AUTHORIZATION, HeaderMap, HeaderValue, RETRY_AFTER, USER_AGENT};
use secrecy::{ExposeSecret, SecretString};
use url::Url;

use crate::error::{Result, TempoError};
use crate::limiter::Limiter;
use crate::raw::{ErrorBody, NewWorklog, WorklogsPage};

const MAX_RETRIES: u32 = 3;
/// Never wait longer than this on a single `Retry-After`.
const MAX_RETRY_AFTER: Duration = Duration::from_secs(60);
const MAX_PAGE_SIZE: usize = 1000;
const MAX_PAGES: usize = 100;
/// Hard cap on worklogs returned by one call.
const MAX_WORKLOGS: usize = 5000;
/// Hard cap on worklogs returned for one issue.
const MAX_ISSUE_WORKLOGS: usize = 2000;

#[derive(Debug, Clone)]
pub struct TempoClient {
    http: reqwest::Client,
    base: Url,
    limiter: Arc<Limiter>,
    page_size: usize,
}

impl TempoClient {
    /// `base_url` is the Tempo v4 root, e.g. `https://api.tempo.io/4` or
    /// `{site}/tempo/4` for the local mock. Plain http is only accepted for
    /// localhost.
    pub fn new(base_url: &str, token: &SecretString) -> Result<Self> {
        let base = normalise_base(base_url)?;
        let mut auth = HeaderValue::from_str(&format!("Bearer {}", token.expose_secret()))
            .map_err(|_| TempoError::Network("credentials contain invalid characters".into()))?;
        auth.set_sensitive(true);

        let mut headers = HeaderMap::new();
        headers.insert(AUTHORIZATION, auth);
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        headers.insert(USER_AGENT, HeaderValue::from_static(concat!("Quay/", env!("CARGO_PKG_VERSION"))));

        let http = reqwest::Client::builder()
            .default_headers(headers)
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .pool_idle_timeout(Duration::from_secs(90))
            .build()?;

        Ok(Self { http, base, limiter: Arc::new(Limiter::new(10.0, 20)), page_size: MAX_PAGE_SIZE })
    }

    /// Overrides the page size. Intended for tests; clamped to 1..=1000.
    #[must_use]
    pub fn with_page_size(mut self, page_size: usize) -> Self {
        self.page_size = page_size.clamp(1, MAX_PAGE_SIZE);
        self
    }

    /// Worklogs for `account_id` with start dates from `from` to `to`
    /// inclusive, both `YYYY-MM-DD`. Paging is followed up to a hard cap.
    pub async fn worklogs(&self, account_id: &str, from: &str, to: &str) -> Result<Vec<Worklog>> {
        let mut out: Vec<Worklog> = Vec::new();
        let mut offset = 0usize;
        for _ in 0..MAX_PAGES {
            let page = self.fetch_page(account_id, from, to, offset).await?;
            let raw_count = page.results.len();
            for value in &page.results {
                match crate::raw::worklog(value) {
                    Some(worklog) => {
                        if out.len() < MAX_WORKLOGS {
                            out.push(worklog);
                        }
                    }
                    None => tracing::warn!("skipping Tempo worklog that could not be mapped"),
                }
            }
            if out.len() >= MAX_WORKLOGS || raw_count == 0 {
                break;
            }
            // Follow `next` when Tempo sent one; also try the next offset when
            // a full page arrived without metadata, stopping on an empty page.
            if page.metadata.next.is_none() && raw_count < self.page_size {
                break;
            }
            offset = offset.saturating_add(raw_count);
        }
        out.truncate(MAX_WORKLOGS);
        Ok(out)
    }

    /// Worklogs on one issue, all time, newest pages followed up to a hard cap.
    pub async fn issue_worklogs(&self, issue_id: &str) -> Result<Vec<Worklog>> {
        let mut out: Vec<Worklog> = Vec::new();
        let mut offset = 0usize;
        for _ in 0..MAX_PAGES {
            let page = self.fetch_issue_page(issue_id, offset).await?;
            let raw_count = page.results.len();
            for value in &page.results {
                match crate::raw::worklog(value) {
                    Some(worklog) => {
                        if out.len() < MAX_ISSUE_WORKLOGS {
                            out.push(worklog);
                        }
                    }
                    None => tracing::warn!("skipping Tempo worklog that could not be mapped"),
                }
            }
            if out.len() >= MAX_ISSUE_WORKLOGS || raw_count == 0 {
                break;
            }
            if page.metadata.next.is_none() && raw_count < self.page_size {
                break;
            }
            offset = offset.saturating_add(raw_count);
        }
        out.truncate(MAX_ISSUE_WORKLOGS);
        Ok(out)
    }

    async fn fetch_issue_page(&self, issue_id: &str, offset: usize) -> Result<WorklogsPage> {
        let mut url = self.base.clone();
        {
            let mut segments = url
                .path_segments_mut()
                .map_err(|()| TempoError::Network("base URL cannot hold a path".into()))?;
            segments.push("worklogs").push("issue").push(issue_id);
        }
        url.query_pairs_mut()
            .append_pair("offset", &offset.to_string())
            .append_pair("limit", &self.page_size.to_string());
        let bytes = self.get_bytes(url).await?;
        serde_json::from_slice(&bytes).map_err(|e| TempoError::Decode(e.to_string()))
    }

    /// Creates one worklog with `POST /worklogs`. A rate limit (429) is
    /// retried after `Retry-After`; server errors and network failures are
    /// not retried, because the worklog may already have been written and a
    /// retry could log time twice.
    pub async fn create_worklog(&self, input: NewWorklog) -> Result<Worklog> {
        let mut url = self.base.clone();
        {
            let mut segments = url
                .path_segments_mut()
                .map_err(|()| TempoError::Network("base URL cannot hold a path".into()))?;
            segments.push("worklogs");
        }
        let body = serde_json::json!({
            "issueId": input.issue_id,
            "authorAccountId": input.author_account_id,
            "startDate": input.start_date,
            "startTime": input.start_time,
            "timeSpentSeconds": input.time_spent_seconds,
            "description": input.description,
        });
        let mut attempt = 0u32;
        loop {
            self.limiter.acquire().await;
            let res = self.http.post(url.clone()).json(&body).send().await?;
            let status = res.status();
            if status.is_success() {
                let bytes = res.bytes().await?;
                let value: serde_json::Value =
                    serde_json::from_slice(&bytes).map_err(|e| TempoError::Decode(e.to_string()))?;
                return crate::raw::worklog(&value)
                    .ok_or_else(|| TempoError::Decode("unexpected worklog response".into()));
            }
            if status == StatusCode::TOO_MANY_REQUESTS {
                let wait = retry_after(res.headers()).unwrap_or_else(|| backoff(attempt + 1));
                if attempt >= MAX_RETRIES {
                    return Err(TempoError::RateLimited);
                }
                tracing::warn!(?wait, "Tempo rate limit, pausing");
                self.limiter.pause(wait).await;
                attempt += 1;
                continue;
            }
            return Err(response_error(res, status).await);
        }
    }

    async fn fetch_page(
        &self,
        account_id: &str,
        from: &str,
        to: &str,
        offset: usize,
    ) -> Result<WorklogsPage> {
        let mut url = self.base.clone();
        {
            let mut segments = url
                .path_segments_mut()
                .map_err(|()| TempoError::Network("base URL cannot hold a path".into()))?;
            segments.push("worklogs").push("user").push(account_id);
        }
        url.query_pairs_mut()
            .append_pair("from", from)
            .append_pair("to", to)
            .append_pair("offset", &offset.to_string())
            .append_pair("limit", &self.page_size.to_string());
        let bytes = self.get_bytes(url).await?;
        serde_json::from_slice(&bytes).map_err(|e| TempoError::Decode(e.to_string()))
    }

    /// Sends a GET with rate limiting and retries: 429 waits for
    /// `Retry-After` (capped), 5xx and network errors back off exponentially,
    /// 401/403 and other 4xx fail at once.
    async fn get_bytes(&self, url: Url) -> Result<Vec<u8>> {
        let mut attempt = 0u32;
        loop {
            self.limiter.acquire().await;
            let res = match self.http.get(url.clone()).send().await {
                Ok(r) => r,
                Err(e) if attempt < MAX_RETRIES && (e.is_connect() || e.is_timeout()) => {
                    attempt += 1;
                    tokio::time::sleep(backoff(attempt)).await;
                    continue;
                }
                Err(e) => return Err(e.into()),
            };
            let status = res.status();
            if status.is_success() {
                return Ok(res.bytes().await?.to_vec());
            }
            match status {
                StatusCode::TOO_MANY_REQUESTS => {
                    let wait = retry_after(res.headers()).unwrap_or_else(|| backoff(attempt + 1));
                    if attempt >= MAX_RETRIES {
                        return Err(TempoError::RateLimited);
                    }
                    tracing::warn!(?wait, "Tempo rate limit, pausing");
                    self.limiter.pause(wait).await;
                    attempt += 1;
                }
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => return Err(TempoError::Auth),
                s if s.is_server_error() && attempt < MAX_RETRIES => {
                    attempt += 1;
                    tokio::time::sleep(backoff(attempt)).await;
                }
                s => return Err(response_error(res, s).await),
            }
        }
    }
}

async fn response_error(res: reqwest::Response, status: StatusCode) -> TempoError {
    if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
        return TempoError::Auth;
    }
    let bytes = res.bytes().await.map(|b| b.to_vec()).unwrap_or_default();
    let message = serde_json::from_slice::<ErrorBody>(&bytes)
        .ok()
        .and_then(|body| body.message())
        .unwrap_or_else(|| status.canonical_reason().unwrap_or("request failed").to_owned());
    TempoError::Http { status: status.as_u16(), message }
}

fn backoff(attempt: u32) -> Duration {
    Duration::from_millis(500u64.saturating_mul(1u64 << attempt.min(6)))
}

fn retry_after(h: &HeaderMap) -> Option<Duration> {
    let secs: u64 = h.get(RETRY_AFTER)?.to_str().ok()?.trim().parse().ok()?;
    Some(Duration::from_secs(secs).min(MAX_RETRY_AFTER))
}

fn normalise_base(input: &str) -> Result<Url> {
    let trimmed = input.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(TempoError::Network("invalid Tempo address: empty".into()));
    }
    let mut url =
        Url::parse(trimmed).map_err(|e| TempoError::Network(format!("invalid Tempo address: {e}")))?;
    let host = url
        .host_str()
        .ok_or_else(|| TempoError::Network("invalid Tempo address: no host".into()))?
        .to_owned();
    let local = host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]";
    match url.scheme() {
        "https" => {}
        "http" if local => {}
        _ => return Err(TempoError::Network("invalid Tempo address: use an https address".into())),
    }
    if host.is_empty() {
        return Err(TempoError::Network("invalid Tempo address: no host".into()));
    }
    let path = url.path().trim_end_matches('/').to_owned();
    url.set_path(if path.is_empty() { "/" } else { &path });
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::header::HeaderValue;

    #[test]
    fn base_url_normalisation() {
        let token = SecretString::from("x");
        let ok = |s: &str| TempoClient::new(s, &token).map(|_| ()).is_ok();
        assert!(ok("https://api.tempo.io/4"));
        assert!(ok("http://127.0.0.1:4818/tempo/4"));
        assert!(ok("http://localhost:4818/tempo/4"));
        assert!(!ok("http://api.tempo.io/4"));
        assert!(!ok(""));
        assert!(!ok("ftp://api.tempo.io/4"));
    }

    #[test]
    fn retry_after_is_capped() {
        let mut h = HeaderMap::new();
        h.insert(RETRY_AFTER, HeaderValue::from_static("5"));
        assert_eq!(retry_after(&h), Some(Duration::from_secs(5)));
        h.insert(RETRY_AFTER, HeaderValue::from_static("9999"));
        assert_eq!(retry_after(&h), Some(MAX_RETRY_AFTER));
        h.insert(RETRY_AFTER, HeaderValue::from_static("soon"));
        assert_eq!(retry_after(&h), None);
    }
}
