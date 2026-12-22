//! Read-only GitHub client: verifies a personal access token (classic or fine-grained) and
//! fetches the user's commits and pull requests from the search API.
//!
//! Commit activity comes from `GET /search/commits` with
//! `author:{login} committer-date:{from}..{to}`: one request covers every
//! repository instead of walking each repository's commit list. Opening and
//! merging use `GET /search/issues` (`type:pr`), and reviews use
//! `reviewed-by:{login}`. Search endpoints allow 30 requests a minute, so the
//! client tracks `X-RateLimit-*` and `Retry-After` and pauses as a whole.

use std::collections::HashSet;
use std::time::Duration;

use chrono::{DateTime, Utc};
use quay_core::{ExternalItem, ExternalKind, ExternalSource, Millis};
use reqwest::StatusCode;
use reqwest::header::{ACCEPT, AUTHORIZATION, HeaderMap, HeaderValue, RETRY_AFTER, USER_AGENT};
use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use tokio::sync::Mutex;
use tokio::time::Instant;
use url::Url;

pub const DEFAULT_BASE_URL: &str = "https://api.github.com";
/// Search API caps at 1000 results (10 pages of 100).
const PER_PAGE: usize = 100;
const MAX_PAGES: usize = 10;
const MAX_RETRIES: u32 = 2;
/// Never wait longer than this in one go. A longer rate-limit window fails
/// the request so the background loop can try again next tick.
const MAX_RATE_WAIT: Duration = Duration::from_secs(45);
const MAX_DETAIL_CHARS: usize = 1000;
const MAX_TITLE_CHARS: usize = 300;

#[derive(Debug, thiserror::Error)]
pub enum GitHubError {
    /// 401, or 403 for a token without the required read permission.
    #[error("GitHub rejected that token")]
    Auth,
    #[error("GitHub rate limit reached, try again later")]
    RateLimited,
    #[error("GitHub returned {status}: {message}")]
    Http { status: u16, message: String },
    #[error("network error: {0}")]
    Network(String),
    #[error("unexpected response: {0}")]
    Decode(String),
    #[error("invalid GitHub address: {0}")]
    InvalidBase(String),
}

impl From<reqwest::Error> for GitHubError {
    fn from(e: reqwest::Error) -> Self {
        if e.is_decode() {
            Self::Decode(e.without_url().to_string())
        } else {
            Self::Network(e.without_url().to_string())
        }
    }
}

pub type Result<T> = std::result::Result<T, GitHubError>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitHubUser {
    pub login: String,
    pub name: Option<String>,
}

#[derive(Debug)]
struct RateGate {
    paused_until: Mutex<Option<Instant>>,
}

impl RateGate {
    fn new() -> Self {
        Self { paused_until: Mutex::new(None) }
    }

    /// Waits for a rate-limit pause, or returns `false` when it is longer
    /// than one request should wait.
    async fn wait(&self) -> bool {
        let until = *self.paused_until.lock().await;
        let Some(until) = until else { return true };
        let now = Instant::now();
        if until <= now {
            return true;
        }
        let wait = until - now;
        if wait > MAX_RATE_WAIT {
            return false;
        }
        tokio::time::sleep(wait).await;
        true
    }

    async fn pause(&self, wait: Duration) {
        let until = Instant::now() + wait;
        let mut guard = self.paused_until.lock().await;
        if guard.is_none_or(|current| current < until) {
            *guard = Some(until);
        }
    }
}

#[derive(Debug, Clone)]
pub struct GitHubClient {
    http: reqwest::Client,
    base: Url,
    gate: std::sync::Arc<RateGate>,
}

impl GitHubClient {
    /// Production client for `https://api.github.com`.
    pub fn new(token: &SecretString) -> Result<Self> {
        Self::with_base(DEFAULT_BASE_URL, token)
    }

    /// Client for a different base URL, used by tests with the local mock.
    /// Plain http is accepted only for loopback addresses.
    pub fn with_base(base_url: &str, token: &SecretString) -> Result<Self> {
        let base = normalise_base(base_url)?;
        let mut auth = HeaderValue::from_str(&format!("Bearer {}", token.expose_secret()))
            .map_err(|_| GitHubError::Auth)?;
        auth.set_sensitive(true);
        let mut headers = HeaderMap::new();
        headers.insert(AUTHORIZATION, auth);
        headers.insert(ACCEPT, HeaderValue::from_static("application/vnd.github+json"));
        headers.insert(USER_AGENT, HeaderValue::from_static(concat!("Quay/", env!("CARGO_PKG_VERSION"))));
        headers.insert("X-GitHub-Api-Version", HeaderValue::from_static("2022-11-28"));
        let http = reqwest::Client::builder()
            .default_headers(headers)
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .pool_idle_timeout(Duration::from_secs(90))
            .build()?;
        Ok(Self { http, base, gate: std::sync::Arc::new(RateGate::new()) })
    }

    /// `GET /user`: checks the token and returns the login to store.
    pub async fn verify(&self) -> Result<GitHubUser> {
        let url = self.endpoint(&["user"], &[]);
        let bytes = self.get_bytes(url).await?;
        let raw: UserRaw = serde_json::from_slice(&bytes).map_err(|e| GitHubError::Decode(e.to_string()))?;
        if raw.login.trim().is_empty() {
            return Err(GitHubError::Decode("missing login".into()));
        }
        Ok(GitHubUser { login: raw.login, name: raw.name.filter(|n| !n.trim().is_empty()) })
    }

    /// Activity by `login` between two local dates (`YYYY-MM-DD`, inclusive):
    /// commits, pull requests opened and merged, and pull requests reviewed.
    pub async fn activity(&self, login: &str, from: &str, to: &str) -> Result<Vec<ExternalItem>> {
        let login = login.trim();
        if login.is_empty() {
            return Err(GitHubError::Decode("missing login".into()));
        }
        let mut out: Vec<ExternalItem> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();

        let commit_query = format!("author:{login} committer-date:{from}..{to}");
        let commits = self.search_commits(&commit_query).await?;
        for raw in commits {
            if let Some(item) = normalise_commit(&raw)
                && seen.insert(item.id.clone())
            {
                out.push(item);
            }
        }

        let opened_query = format!("author:{login} type:pr created:{from}..{to}");
        for raw in self.search_issues(&opened_query).await? {
            if let Some(item) = normalise_pull(&raw, ExternalKind::PullRequestOpened)
                && seen.insert(item.id.clone())
            {
                out.push(item);
            }
        }

        let merged_query = format!("author:{login} type:pr is:merged merged:{from}..{to}");
        for raw in self.search_issues(&merged_query).await? {
            if let Some(item) = normalise_pull(&raw, ExternalKind::PullRequestMerged)
                && seen.insert(item.id.clone())
            {
                out.push(item);
            }
        }

        let reviewed_query = format!("reviewed-by:{login} type:pr updated:{from}..{to}");
        for raw in self.search_issues(&reviewed_query).await? {
            if let Some(item) = normalise_pull(&raw, ExternalKind::PullRequestReviewed)
                && seen.insert(item.id.clone())
            {
                out.push(item);
            }
        }

        out.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.id.cmp(&b.id)));
        Ok(out)
    }

    async fn search_commits(&self, query: &str) -> Result<Vec<CommitItemRaw>> {
        let mut out = Vec::new();
        for page in 1..=MAX_PAGES {
            let url = self.endpoint(
                &["search", "commits"],
                &[
                    ("q", query.to_owned()),
                    ("sort", "committer-date".to_owned()),
                    ("order", "asc".to_owned()),
                    ("per_page", PER_PAGE.to_string()),
                    ("page", page.to_string()),
                ],
            );
            let bytes = self.get_bytes(url).await?;
            let page_raw: SearchRaw<CommitItemRaw> =
                serde_json::from_slice(&bytes).map_err(|e| GitHubError::Decode(e.to_string()))?;
            let count = page_raw.items.len();
            let total = page_raw.total_count.unwrap_or(0);
            out.extend(page_raw.items);
            if count < PER_PAGE || out.len() >= total {
                break;
            }
        }
        Ok(out)
    }

    async fn search_issues(&self, query: &str) -> Result<Vec<IssueItemRaw>> {
        let mut out = Vec::new();
        for page in 1..=MAX_PAGES {
            let url = self.endpoint(
                &["search", "issues"],
                &[("q", query.to_owned()), ("per_page", PER_PAGE.to_string()), ("page", page.to_string())],
            );
            let bytes = self.get_bytes(url).await?;
            let page_raw: SearchRaw<IssueItemRaw> =
                serde_json::from_slice(&bytes).map_err(|e| GitHubError::Decode(e.to_string()))?;
            let count = page_raw.items.len();
            let total = page_raw.total_count.unwrap_or(0);
            out.extend(page_raw.items);
            if count < PER_PAGE || out.len() >= total {
                break;
            }
        }
        Ok(out)
    }

    fn endpoint(&self, segments: &[&str], query: &[(&str, String)]) -> Url {
        let mut url = self.base.clone();
        if let Ok(mut parts) = url.path_segments_mut() {
            parts.pop_if_empty();
            for segment in segments {
                parts.push(segment);
            }
        }
        if !query.is_empty() {
            let mut pairs = url.query_pairs_mut();
            for (key, value) in query {
                pairs.append_pair(key, value);
            }
        }
        url
    }

    /// GET with rate-limit pausing. A 429 or a 403 with rate-limit headers
    /// waits for `Retry-After` or the reset time (capped), then retries.
    async fn get_bytes(&self, url: Url) -> Result<Vec<u8>> {
        let mut attempt = 0u32;
        loop {
            if !self.gate.wait().await {
                return Err(GitHubError::RateLimited);
            }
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
            let headers = res.headers().clone();
            self.note_headers(&headers).await;

            if status.is_success() {
                return Ok(res.bytes().await?.to_vec());
            }
            match status {
                StatusCode::TOO_MANY_REQUESTS => {
                    let wait = rate_wait(&headers).unwrap_or_else(|| backoff(attempt + 1));
                    if attempt >= MAX_RETRIES || wait > MAX_RATE_WAIT {
                        return Err(GitHubError::RateLimited);
                    }
                    tracing::warn!(?wait, "GitHub rate limit, pausing");
                    self.gate.pause(wait).await;
                    attempt += 1;
                }
                StatusCode::FORBIDDEN if is_rate_limited(&headers) => {
                    let wait = rate_wait(&headers).unwrap_or_else(|| backoff(attempt + 1));
                    if attempt >= MAX_RETRIES || wait > MAX_RATE_WAIT {
                        return Err(GitHubError::RateLimited);
                    }
                    tracing::warn!(?wait, "GitHub rate limit, pausing");
                    self.gate.pause(wait).await;
                    attempt += 1;
                }
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => return Err(GitHubError::Auth),
                s if s.is_server_error() && attempt < MAX_RETRIES => {
                    attempt += 1;
                    tokio::time::sleep(backoff(attempt)).await;
                }
                s => {
                    let bytes = res.bytes().await.map(|b| b.to_vec()).unwrap_or_default();
                    let message = serde_json::from_slice::<ErrorBody>(&bytes)
                        .ok()
                        .and_then(|b| b.message)
                        .filter(|m| !m.trim().is_empty())
                        .unwrap_or_else(|| s.canonical_reason().unwrap_or("request failed").to_owned());
                    return Err(GitHubError::Http { status: s.as_u16(), message });
                }
            }
        }
    }

    /// Stores a pause until the reset time when the remaining budget is 0.
    async fn note_headers(&self, headers: &HeaderMap) {
        let remaining = headers
            .get("x-ratelimit-remaining")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<u64>().ok());
        let reset = headers
            .get("x-ratelimit-reset")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<i64>().ok());
        if remaining == Some(0)
            && let Some(wait) = reset_wait(reset)
            && !wait.is_zero()
            && wait <= MAX_RATE_WAIT
        {
            self.gate.pause(wait).await;
        }
    }
}

fn normalise_commit(raw: &CommitItemRaw) -> Option<ExternalItem> {
    let message = raw.commit.message.as_deref().unwrap_or("").trim();
    let mut lines = message.lines();
    let title = lines.next().unwrap_or("Commit").trim();
    let body = lines.collect::<Vec<_>>().join("\n");
    let body = body.trim();
    let date = raw
        .commit
        .committer
        .as_ref()
        .and_then(|c| c.date.as_deref())
        .or_else(|| raw.commit.author.as_ref().and_then(|a| a.date.as_deref()))?;
    let at = parse_time(date)?;
    let repo = raw.repository.as_ref().map(|r| r.full_name.clone()).filter(|s| !s.is_empty());
    let title = if title.is_empty() {
        let short = raw.sha.chars().take(7).collect::<String>();
        format!("Commit {short}")
    } else {
        truncate(title, MAX_TITLE_CHARS)
    };
    let detail = if body.is_empty() { None } else { Some(truncate(body, MAX_DETAIL_CHARS)) };
    Some(ExternalItem {
        id: format!("commit-{}", raw.sha),
        source: ExternalSource::Github,
        kind: ExternalKind::Commit,
        title,
        repo,
        url: raw.html_url.clone(),
        at,
        end: None,
        all_day: false,
        detail,
        location: None,
        calendar: None,
        number: None,
    })
}

fn normalise_pull(raw: &IssueItemRaw, kind: ExternalKind) -> Option<ExternalItem> {
    let number = raw.number?;
    let opened = raw.created_at.as_deref().and_then(parse_time);
    let merged = raw
        .pull_request
        .as_ref()
        .and_then(|p| p.merged_at.as_deref())
        .and_then(parse_time)
        .or_else(|| raw.closed_at.as_deref().and_then(parse_time));
    let updated = raw.updated_at.as_deref().and_then(parse_time);
    let at = match kind {
        ExternalKind::PullRequestOpened => opened?,
        ExternalKind::PullRequestMerged => merged.or(updated)?,
        ExternalKind::PullRequestReviewed => updated.or(opened)?,
        _ => updated.or(opened)?,
    };
    let repo = raw
        .repository_url
        .as_deref()
        .and_then(|u| {
            let parts: Vec<&str> = u.trim_end_matches('/').rsplit('/').take(2).collect();
            if parts.len() == 2 { Some(format!("{}/{}", parts[1], parts[0])) } else { None }
        })
        .or_else(|| {
            raw.html_url.as_deref().and_then(|u| {
                let parts: Vec<&str> = u.trim_end_matches('/').split('/').collect();
                let idx = parts.iter().position(|p| *p == "pull")?;
                if idx >= 3 { Some(format!("{}/{}", parts[idx - 2], parts[idx - 1])) } else { None }
            })
        });
    let id_kind = match kind {
        ExternalKind::PullRequestOpened => "opened",
        ExternalKind::PullRequestMerged => "merged",
        ExternalKind::PullRequestReviewed => "reviewed",
        _ => "pr",
    };
    let key = repo.clone().unwrap_or_else(|| format!("pr-{number}"));
    let title = raw.title.as_deref().unwrap_or("Pull request").trim();
    let detail = raw.body.as_deref().map(str::trim).filter(|b| !b.is_empty()).map(|b| {
        let single = b.split_whitespace().collect::<Vec<_>>().join(" ");
        truncate(&single, MAX_DETAIL_CHARS)
    });
    Some(ExternalItem {
        id: format!("pr-{key}#{number}-{id_kind}"),
        source: ExternalSource::Github,
        kind,
        title: truncate(if title.is_empty() { "Pull request" } else { title }, MAX_TITLE_CHARS),
        repo,
        url: raw.html_url.clone(),
        at,
        end: None,
        all_day: false,
        detail,
        location: None,
        calendar: None,
        number: Some(number),
    })
}

fn truncate(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('\u{2026}');
    out
}

fn parse_time(text: &str) -> Option<Millis> {
    DateTime::parse_from_rfc3339(text.trim()).ok().map(|dt| dt.with_timezone(&Utc).timestamp_millis())
}

fn rate_wait(headers: &HeaderMap) -> Option<Duration> {
    if let Some(secs) =
        headers.get(RETRY_AFTER).and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<u64>().ok())
    {
        return Some(Duration::from_secs(secs));
    }
    let reset = headers
        .get("x-ratelimit-reset")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<i64>().ok())?;
    reset_wait(Some(reset)).or_else(|| Some(Duration::from_secs(1)))
}

fn reset_wait(reset: Option<i64>) -> Option<Duration> {
    let reset = reset?;
    let now = Utc::now().timestamp();
    let secs = reset.saturating_sub(now).max(1);
    Some(Duration::from_secs(u64::try_from(secs).unwrap_or(u64::MAX)))
}

fn is_rate_limited(headers: &HeaderMap) -> bool {
    let remaining = headers.get("x-ratelimit-remaining").and_then(|v| v.to_str().ok()).map(str::trim);
    remaining == Some("0") || headers.contains_key(RETRY_AFTER)
}

fn backoff(attempt: u32) -> Duration {
    Duration::from_millis(500u64.saturating_mul(1u64 << attempt.min(6)))
}

fn normalise_base(input: &str) -> Result<Url> {
    let trimmed = input.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(GitHubError::InvalidBase("empty".into()));
    }
    let mut url = Url::parse(trimmed).map_err(|e| GitHubError::InvalidBase(e.to_string()))?;
    let host = url.host_str().map(str::to_owned).ok_or_else(|| GitHubError::InvalidBase("no host".into()))?;
    let local = host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]";
    match url.scheme() {
        "https" => {}
        "http" if local => {}
        _ => return Err(GitHubError::InvalidBase("use an https address".into())),
    }
    let path = url.path().trim_end_matches('/').to_owned();
    url.set_path(if path.is_empty() { "/" } else { &path });
    Ok(url)
}

#[derive(Debug, Deserialize)]
struct ErrorBody {
    #[serde(default)]
    message: Option<String>,
}

#[derive(Debug, Deserialize)]
struct UserRaw {
    #[serde(default)]
    login: String,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SearchRaw<T> {
    #[serde(default)]
    total_count: Option<usize>,
    items: Vec<T>,
}

#[derive(Debug, Deserialize)]
struct CommitItemRaw {
    #[serde(default)]
    sha: String,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    commit: CommitRaw,
    #[serde(default)]
    repository: Option<RepositoryRaw>,
}

#[derive(Debug, Default, Deserialize)]
struct CommitRaw {
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    author: Option<CommitPersonRaw>,
    #[serde(default)]
    committer: Option<CommitPersonRaw>,
}

#[derive(Debug, Deserialize)]
struct CommitPersonRaw {
    #[serde(default)]
    date: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RepositoryRaw {
    #[serde(default)]
    full_name: String,
}

#[derive(Debug, Deserialize)]
struct IssueItemRaw {
    #[serde(default)]
    number: Option<u32>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    repository_url: Option<String>,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default)]
    updated_at: Option<String>,
    #[serde(default)]
    closed_at: Option<String>,
    #[serde(default)]
    pull_request: Option<PullRequestRaw>,
}

#[derive(Debug, Deserialize)]
struct PullRequestRaw {
    #[serde(default)]
    merged_at: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_url_rules() {
        let token = SecretString::from("x");
        assert!(GitHubClient::with_base("https://api.github.com", &token).is_ok());
        assert!(GitHubClient::with_base("http://127.0.0.1:4818/github", &token).is_ok());
        assert!(GitHubClient::with_base("http://api.github.com", &token).is_err());
        assert!(GitHubClient::with_base("", &token).is_err());
    }

    #[test]
    fn normalises_a_commit() {
        let raw: CommitItemRaw = serde_json::from_value(serde_json::json!({
            "sha": "abcdef1234567890",
            "html_url": "https://github.com/halden/app/commit/abcdef1234567890",
            "commit": {
                "message": "Fix pallet sync\n\nTrailing space in depot code\nSecond line",
                "committer": { "date": "2026-12-15T10:20:30Z" }
            },
            "repository": { "full_name": "halden/app" }
        }))
        .unwrap();
        let item = normalise_commit(&raw).unwrap();
        assert_eq!(item.id, "commit-abcdef1234567890");
        assert_eq!(item.source, ExternalSource::Github);
        assert_eq!(item.kind, ExternalKind::Commit);
        assert_eq!(item.title, "Fix pallet sync");
        assert_eq!(item.repo.as_deref(), Some("halden/app"));
        assert_eq!(item.at, 1_797_330_030_000);
        assert!(item.detail.as_deref().unwrap_or("").contains("Trailing space"));
        assert!(!item.all_day);
    }

    #[test]
    fn normalises_pr_kinds_with_distinct_ids() {
        let raw: IssueItemRaw = serde_json::from_value(serde_json::json!({
            "number": 231,
            "title": "Route cache",
            "body": "Line one\nLine two",
            "html_url": "https://github.com/halden/app/pull/231",
            "repository_url": "https://api.github.com/repos/halden/app",
            "created_at": "2026-12-14T09:00:00Z",
            "updated_at": "2026-12-16T11:00:00Z",
            "closed_at": "2026-12-16T12:00:00Z",
            "pull_request": { "merged_at": "2026-12-16T12:00:00Z" }
        }))
        .unwrap();
        let opened = normalise_pull(&raw, ExternalKind::PullRequestOpened).unwrap();
        let merged = normalise_pull(&raw, ExternalKind::PullRequestMerged).unwrap();
        let reviewed = normalise_pull(&raw, ExternalKind::PullRequestReviewed).unwrap();
        assert_eq!(opened.id, "pr-halden/app#231-opened");
        assert_eq!(merged.id, "pr-halden/app#231-merged");
        assert_eq!(reviewed.id, "pr-halden/app#231-reviewed");
        assert_ne!(opened.at, merged.at);
        assert_eq!(opened.repo.as_deref(), Some("halden/app"));
        assert_eq!(opened.number, Some(231));
        assert_eq!(opened.detail.as_deref(), Some("Line one Line two"));
    }

    #[test]
    fn parses_rate_limit_headers() {
        let mut h = HeaderMap::new();
        h.insert(RETRY_AFTER, HeaderValue::from_static("7"));
        assert_eq!(rate_wait(&h), Some(Duration::from_secs(7)));
        assert!(is_rate_limited(&h));

        let mut h = HeaderMap::new();
        h.insert("x-ratelimit-remaining", HeaderValue::from_static("0"));
        assert!(is_rate_limited(&h));
        let mut h = HeaderMap::new();
        h.insert("x-ratelimit-remaining", HeaderValue::from_static("42"));
        assert!(!is_rate_limited(&h));
        assert!(rate_wait(&h).is_none());
    }
}
