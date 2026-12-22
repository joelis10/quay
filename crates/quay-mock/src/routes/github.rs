//! Mock GitHub REST search API under `/github`.

use std::collections::HashMap;

use axum::extract::{Query, State};
use axum::http::header::HeaderValue;
use axum::response::Response;
use serde_json::{Value, json};

use super::json_response;
use crate::state::MockState;
use crate::{GITHUB_LOGIN, GITHUB_TOKEN};

fn rate_headers(response: &mut Response, now_secs: i64) {
    let headers = response.headers_mut();
    headers.insert("x-ratelimit-limit", HeaderValue::from_static("30"));
    headers.insert("x-ratelimit-remaining", HeaderValue::from_static("29"));
    if let Ok(value) = HeaderValue::from_str(&(now_secs + 60).to_string()) {
        headers.insert("x-ratelimit-reset", value);
    }
}

pub(super) async fn user(State(state): State<MockState>) -> Response {
    let now = state.with(|inner| inner.now);
    let mut response = json_response(json!({
        "login": GITHUB_LOGIN,
        "name": "Sam Okafor",
        "id": 1001,
        "type": "User"
    }));
    rate_headers(&mut response, now / 1000);
    response
}

fn date_range(query: &str, key: &str) -> Option<(String, String)> {
    for part in query.split_whitespace() {
        if let Some(rest) = part.strip_prefix(&format!("{key}:")) {
            let (from, to) = rest.split_once("..")?;
            return Some((from.chars().take(10).collect(), to.chars().take(10).collect()));
        }
    }
    None
}

fn in_range(date: &str, range: &Option<(String, String)>) -> bool {
    let Some((from, to)) = range else { return true };
    let day: String = date.chars().take(10).collect();
    day.as_str() >= from.as_str() && day.as_str() <= to.as_str()
}

struct CommitSeed {
    sha: &'static str,
    message: &'static str,
    date: &'static str,
    repo: &'static str,
}

const COMMITS: &[CommitSeed] = &[
    CommitSeed {
        sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
        message: "Fix pallet scanner sync retry\n\nCleared the depot code trailing space",
        date: "2026-12-14T09:15:00Z",
        repo: "halden/portal",
    },
    CommitSeed {
        sha: "b2c3d4e5f60718293a4b5c6d7e8f901234567890",
        message: "Add invoice footer template",
        date: "2026-12-15T14:30:00Z",
        repo: "brightwell/billing",
    },
    CommitSeed {
        sha: "c3d4e5f60718293a4b5c6d7e8f90123456789012",
        message: "Tidy webhook retry backoff",
        date: "2026-12-16T11:05:00Z",
        repo: "halden/portal",
    },
];

struct PullSeed {
    number: u32,
    title: &'static str,
    body: &'static str,
    created: &'static str,
    updated: &'static str,
    merged: Option<&'static str>,
    repo: &'static str,
    reviewed_by: &'static [&'static str],
}

const PULLS: &[PullSeed] = &[
    PullSeed {
        number: 231,
        title: "Route cache refresh",
        body: "Keeps routes fresh across depots",
        created: "2026-12-14T10:00:00Z",
        updated: "2026-12-16T15:00:00Z",
        merged: Some("2026-12-16T15:00:00Z"),
        repo: "halden/portal",
        reviewed_by: &["priya-n"],
    },
    PullSeed {
        number: 88,
        title: "Invoice footer overlap",
        body: "Stops the footer clipping totals",
        created: "2026-12-15T10:00:00Z",
        updated: "2026-12-17T09:00:00Z",
        merged: None,
        repo: "brightwell/billing",
        reviewed_by: &[GITHUB_LOGIN],
    },
    PullSeed {
        number: 145,
        title: "Depot label export",
        body: "Adds a CSV export for depot labels",
        created: "2026-12-10T09:00:00Z",
        updated: "2026-12-13T12:00:00Z",
        merged: Some("2026-12-12T12:00:00Z"),
        repo: "halden/portal",
        reviewed_by: &[GITHUB_LOGIN],
    },
];

pub(super) async fn search_commits(
    State(state): State<MockState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let now = state.with(|inner| inner.now);
    let q = query.get("q").map(String::as_str).unwrap_or("");
    let range = date_range(q, "committer-date");
    let filtered: Vec<&CommitSeed> = COMMITS.iter().filter(|c| in_range(c.date, &range)).collect();
    let total = filtered.len();
    let per_page = query.get("per_page").and_then(|v| v.parse::<usize>().ok()).unwrap_or(30).clamp(1, 100);
    let page = query.get("page").and_then(|v| v.parse::<usize>().ok()).unwrap_or(1).max(1);
    let start = (page - 1).saturating_mul(per_page).min(total);
    let end = (start + per_page).min(total);
    let items: Vec<Value> = filtered[start..end]
        .iter()
        .map(|c| {
            let url = format!("https://github.com/{}/commit/{}", c.repo, c.sha);
            json!({
                "sha": c.sha,
                "html_url": url,
                "commit": {
                    "message": c.message,
                    "author": { "date": c.date },
                    "committer": { "date": c.date }
                },
                "repository": { "full_name": c.repo }
            })
        })
        .collect();
    let mut response = json_response(json!({
        "total_count": total,
        "incomplete_results": false,
        "items": items
    }));
    rate_headers(&mut response, now / 1000);
    response
}

pub(super) async fn search_issues(
    State(state): State<MockState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let now = state.with(|inner| inner.now);
    let q = query.get("q").map(String::as_str).unwrap_or("");
    let merged_only = q.contains("is:merged");
    let reviewed = q.starts_with("reviewed-by:") || q.contains(" reviewed-by:");
    let range =
        date_range(q, "merged").or_else(|| date_range(q, "created")).or_else(|| date_range(q, "updated"));
    let filtered: Vec<&PullSeed> = PULLS
        .iter()
        .filter(|p| {
            if merged_only && p.merged.is_none() {
                return false;
            }
            if reviewed && !p.reviewed_by.contains(&GITHUB_LOGIN) {
                return false;
            }
            if !reviewed && !merged_only && !q.contains("author:") {
                return false;
            }
            let date = if merged_only && range.is_some() {
                p.merged.unwrap_or(p.updated)
            } else if reviewed {
                p.updated
            } else if q.contains("created:") || date_range(q, "created").is_some() {
                p.created
            } else {
                p.updated
            };
            in_range(date, &range)
        })
        .collect();
    let total = filtered.len();
    let per_page = query.get("per_page").and_then(|v| v.parse::<usize>().ok()).unwrap_or(30).clamp(1, 100);
    let page = query.get("page").and_then(|v| v.parse::<usize>().ok()).unwrap_or(1).max(1);
    let start = (page - 1).saturating_mul(per_page).min(total);
    let end = (start + per_page).min(total);
    let items: Vec<Value> = filtered[start..end]
        .iter()
        .map(|p| {
            json!({
                "number": p.number,
                "title": p.title,
                "body": p.body,
                "html_url": format!("https://github.com/{}/pull/{}", p.repo, p.number),
                "repository_url": format!("https://api.github.com/repos/{}", p.repo),
                "created_at": p.created,
                "updated_at": p.updated,
                "closed_at": p.merged,
                "pull_request": { "merged_at": p.merged }
            })
        })
        .collect();
    let mut response = json_response(json!({
        "total_count": total,
        "incomplete_results": false,
        "items": items
    }));
    rate_headers(&mut response, now / 1000);
    response
}

#[allow(dead_code)]
fn _token() -> &'static str {
    GITHUB_TOKEN
}
