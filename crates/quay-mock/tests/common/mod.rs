#![allow(dead_code)]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use quay_mock::{Fixtures, JIRA_EMAIL, JIRA_TOKEN, MockServer, TEMPO_TOKEN};
use reqwest::{Client, Method, Response, StatusCode};
use serde_json::{Value, json};

/// 2026-12-17T16:41:07.118Z.
pub const NOW: i64 = 1_797_525_667_118;

pub fn client() -> Client {
    Client::builder().no_proxy().build().unwrap()
}

pub async fn standard_server() -> MockServer {
    MockServer::start(Fixtures::standard(NOW)).await.unwrap()
}

pub async fn worst_server() -> MockServer {
    MockServer::start(Fixtures::worst_case(NOW)).await.unwrap()
}

pub async fn picker_server() -> MockServer {
    MockServer::start(Fixtures::picker_approvers(NOW)).await.unwrap()
}

pub async fn jira(
    client: &Client,
    server: &MockServer,
    method: Method,
    path: &str,
    body: Option<&Value>,
) -> Response {
    let mut request = client
        .request(method, format!("{}{}", server.base_url(), path))
        .basic_auth(JIRA_EMAIL, Some(JIRA_TOKEN));
    if let Some(body) = body {
        request = request.json(body);
    }
    request.send().await.unwrap()
}

pub async fn jira_json(
    client: &Client,
    server: &MockServer,
    method: Method,
    path: &str,
    body: Option<&Value>,
) -> (StatusCode, Value) {
    let response = jira(client, server, method, path, body).await;
    let status = response.status();
    let value = response.json().await.unwrap_or(Value::Null);
    (status, value)
}

pub async fn jira_get(client: &Client, server: &MockServer, path: &str) -> (StatusCode, Value) {
    jira_json(client, server, Method::GET, path, None).await
}

pub async fn jira_post(
    client: &Client,
    server: &MockServer,
    path: &str,
    body: &Value,
) -> (StatusCode, Value) {
    jira_json(client, server, Method::POST, path, Some(body)).await
}

pub async fn jira_put(client: &Client, server: &MockServer, path: &str, body: &Value) -> (StatusCode, Value) {
    jira_json(client, server, Method::PUT, path, Some(body)).await
}

pub async fn tempo(
    client: &Client,
    server: &MockServer,
    method: Method,
    path_or_url: &str,
    body: Option<&Value>,
) -> Response {
    let url = if path_or_url.starts_with("http://") || path_or_url.starts_with("https://") {
        path_or_url.to_string()
    } else {
        format!("{}{}", server.base_url(), path_or_url)
    };
    let mut request = client.request(method, url).bearer_auth(TEMPO_TOKEN);
    if let Some(body) = body {
        request = request.json(body);
    }
    request.send().await.unwrap()
}

pub async fn tempo_json(
    client: &Client,
    server: &MockServer,
    method: Method,
    path_or_url: &str,
    body: Option<&Value>,
) -> (StatusCode, Value) {
    let response = tempo(client, server, method, path_or_url, body).await;
    let status = response.status();
    let value = response.json().await.unwrap_or(Value::Null);
    (status, value)
}

pub async fn search(client: &Client, server: &MockServer, body: &Value) -> (StatusCode, Value) {
    jira_post(client, server, "/rest/api/3/search/jql", body).await
}

/// Pages through POST /rest/api/3/search/jql until isLast and returns every issue.
pub async fn search_all(client: &Client, server: &MockServer, body: &Value) -> Vec<Value> {
    let mut issues = Vec::new();
    let mut request = body.clone();
    for _ in 0..200 {
        let (status, page) = search(client, server, &request).await;
        assert_eq!(status, StatusCode::OK, "search failed: {page}");
        issues.extend(page["issues"].as_array().cloned().unwrap_or_default());
        if page["isLast"].as_bool() == Some(true) {
            assert!(page.get("nextPageToken").is_none(), "last page must omit nextPageToken");
            return issues;
        }
        assert_eq!(page["isLast"].as_bool(), Some(false));
        let token = page["nextPageToken"].as_str().expect("non-last page needs nextPageToken").to_string();
        request["nextPageToken"] = Value::String(token);
    }
    panic!("search did not finish within 200 pages");
}

pub async fn search_keys(client: &Client, server: &MockServer, jql: &str) -> Vec<String> {
    let issues = search_all(client, server, &json!({ "jql": jql, "maxResults": 100 })).await;
    issues.iter().filter_map(|issue| issue["key"].as_str().map(ToString::to_string)).collect()
}

pub async fn issue(client: &Client, server: &MockServer, key: &str) -> Value {
    let (status, value) = jira_get(client, server, &format!("/rest/api/3/issue/{key}")).await;
    assert_eq!(status, StatusCode::OK, "issue {key}: {value}");
    value
}

pub fn keys_of(issues: &[Value]) -> Vec<String> {
    let mut keys: Vec<String> =
        issues.iter().filter_map(|issue| issue["key"].as_str().map(ToString::to_string)).collect();
    keys.sort();
    keys
}
