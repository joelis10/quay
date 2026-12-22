//! The Tempo client against the mock server.
#![allow(clippy::unwrap_used)]

use std::collections::HashSet;
use std::time::Duration;

use quay_mock::{Failure, Fixtures, MockServer, TEMPO_TOKEN};
use quay_tempo::{TempoClient, TempoError};
use secrecy::SecretString;
use time::format_description::FormatItem;
use time::macros::format_description;
use time::{Date, PrimitiveDateTime, Time};

const NOW: i64 = 1_797_525_667_118;
const ME_ID: &str = "me-0001";

const DATE: &[FormatItem<'static>] = format_description!("[year]-[month]-[day]");
const TIME: &[FormatItem<'static>] = format_description!("[hour]:[minute]:[second]");

fn millis(date: &str, time_text: &str) -> i64 {
    let date = Date::parse(date, DATE).unwrap();
    let time = Time::parse(time_text, TIME).unwrap();
    PrimitiveDateTime::new(date, time).assume_utc().unix_timestamp() * 1000
}

async fn start() -> (MockServer, TempoClient) {
    let server = MockServer::start(Fixtures::standard(NOW)).await.unwrap();
    let client = TempoClient::new(&server.tempo_base_url(), &SecretString::from(TEMPO_TOKEN)).unwrap();
    (server, client)
}

#[tokio::test]
async fn lists_this_weeks_worklogs() {
    let (server, client) = start().await;
    let worklogs = client.worklogs(ME_ID, "2026-12-14", "2026-12-20").await.unwrap();
    // Monday 2026-12-14 to Sunday 2026-12-20 has today's six entries plus
    // two yesterday and two on Tuesday.
    assert_eq!(worklogs.len(), 10);
    assert!(worklogs.iter().all(|w| w.author_account_id == ME_ID));
    assert!(worklogs.iter().all(|w| w.issue_id.parse::<u64>().is_ok()));
    server.stop().await;
}

#[tokio::test]
async fn maps_started_times_and_ids() {
    let (server, client) = start().await;
    let worklogs = client.worklogs(ME_ID, "2026-12-17", "2026-12-17").await.unwrap();
    assert_eq!(worklogs.len(), 6);
    let mock = server.state().worklogs();
    let source =
        mock.iter().find(|w| w["description"] == "Investigated scanner sync logs for Leeds depot").unwrap();
    let expected_id = source["tempoWorklogId"].as_u64().unwrap().to_string();
    let got = worklogs.iter().find(|w| w.tempo_id == expected_id).unwrap();
    assert_eq!(got.issue_id, source["issue"]["id"].as_u64().unwrap().to_string());
    assert_eq!(got.author_account_id, ME_ID);
    assert_eq!(got.started, millis("2026-12-17", "08:30:00"));
    assert_eq!(got.duration_seconds, 2700);
    assert_eq!(got.description, "Investigated scanner sync logs for Leeds depot");
    assert_eq!(got.updated, millis("2026-12-17", "08:30:00"));
    server.stop().await;
}

#[tokio::test]
async fn pages_through_small_page_sizes() {
    let (server, client) = start().await;
    let client = client.with_page_size(2);
    server.state().clear_requests();
    let worklogs = client.worklogs(ME_ID, "2026-11-01", "2026-12-20").await.unwrap();
    assert_eq!(worklogs.len(), 15);
    let unique: HashSet<_> = worklogs.iter().map(|w| w.tempo_id.clone()).collect();
    assert_eq!(unique.len(), 15);
    let requests = server.state().requests();
    assert!(requests.len() >= 8, "expected several pages, got {}", requests.len());
    assert!(requests.iter().all(|r| r.method == "GET"));
    assert!(requests.iter().all(|r| r.path == "/tempo/4/worklogs/user/me-0001"));
    assert!(requests.iter().all(|r| r.query.contains("limit=2")));
    assert!(requests.iter().any(|r| r.query.contains("offset=2")));
    server.stop().await;
}

#[tokio::test]
async fn wrong_token_is_auth_error() {
    let server = MockServer::start(Fixtures::standard(NOW)).await.unwrap();
    let client = TempoClient::new(&server.tempo_base_url(), &SecretString::from("wrong")).unwrap();
    let err = client.worklogs(ME_ID, "2026-12-14", "2026-12-20").await.unwrap_err();
    assert!(matches!(err, TempoError::Auth));
    server.stop().await;
}

#[tokio::test]
async fn recovers_from_rate_limit_and_server_errors() {
    let (server, client) = start().await;
    server.state().fail_next(Failure::RateLimited { retry_after_secs: 1 }, 1);
    server.state().fail_next(Failure::ServerError, 1);
    let started = std::time::Instant::now();
    let worklogs = client.worklogs(ME_ID, "2026-12-17", "2026-12-17").await.unwrap();
    assert_eq!(worklogs.len(), 6);
    assert!(started.elapsed() >= Duration::from_secs(1));
    server.stop().await;
}

#[tokio::test]
async fn gives_up_after_repeated_rate_limits() {
    let (server, client) = start().await;
    server.state().fail_next(Failure::RateLimited { retry_after_secs: 0 }, 10);
    let err = client.worklogs(ME_ID, "2026-12-17", "2026-12-17").await.unwrap_err();
    assert!(matches!(err, TempoError::RateLimited));
    server.stop().await;
}

fn issue_id(server: &MockServer, key: &str) -> u64 {
    server.state().issue(key).unwrap()["id"].as_str().unwrap().parse().unwrap()
}

fn request_json(request: &quay_mock::RecordedRequest) -> serde_json::Value {
    serde_json::from_str(&request.body).unwrap()
}

#[tokio::test]
async fn lists_all_worklogs_on_an_issue_with_paging() {
    let (server, client) = start().await;
    let id = issue_id(&server, "HAL-1");
    // HAL-1 already has one standard worklog; add four more for other people.
    assert!(server.state().add_worklog("HAL-1", "priya-0002", "2026-12-10", "09:00:00", 600, "Old entry"));
    assert!(server.state().add_worklog("HAL-1", ME_ID, "2026-12-11", "10:15:00", 900, "Pairing"));
    assert!(server.state().add_worklog("HAL-1", "john-0003", "2026-12-12", "11:30:00", 1200, "Review"));
    assert!(server.state().add_worklog("HAL-1", ME_ID, "2026-12-13", "12:45:00", 1800, "Fix"));
    server.state().clear_requests();

    let client = client.with_page_size(2);
    let worklogs = client.issue_worklogs(&id.to_string()).await.unwrap();
    assert_eq!(worklogs.len(), 5);
    let unique: HashSet<_> = worklogs.iter().map(|w| w.tempo_id.clone()).collect();
    assert_eq!(unique.len(), 5);
    assert!(worklogs.iter().all(|w| w.issue_id == id.to_string()));
    let requests = server.state().requests();
    assert!(requests.len() >= 3, "expected several pages, got {}", requests.len());
    assert!(requests.iter().all(|r| r.method == "GET"));
    assert!(requests.iter().all(|r| r.path == format!("/tempo/4/worklogs/issue/{id}")));
    assert!(requests.iter().all(|r| r.query.contains("limit=2")));
    assert!(requests.iter().any(|r| r.query.contains("offset=2")));

    // A nonexistent issue is a readable 404 from the mock.
    let err = client.issue_worklogs("999999").await.unwrap_err();
    match err {
        TempoError::Http { status: 404, message } => assert!(message.contains("999999"), "{message}"),
        other => panic!("expected 404, got {other:?}"),
    }
    server.stop().await;
}

#[tokio::test]
async fn creates_a_worklog_with_the_exact_body() {
    let (server, client) = start().await;
    let id = issue_id(&server, "HAL-10");
    server.state().clear_requests();
    let created = client
        .create_worklog(quay_tempo::NewWorklog {
            issue_id: id,
            author_account_id: ME_ID.to_owned(),
            start_date: "2026-12-17".to_owned(),
            start_time: "15:05:00".to_owned(),
            time_spent_seconds: 3900,
            description: "Webhook retry backoff".to_owned(),
        })
        .await
        .unwrap();
    assert_eq!(created.issue_id, id.to_string());
    assert_eq!(created.author_account_id, ME_ID);
    assert_eq!(created.started, millis("2026-12-17", "15:05:00"));
    assert_eq!(created.duration_seconds, 3900);
    assert_eq!(created.description, "Webhook retry backoff");
    assert_eq!(created.updated, (NOW / 1000) * 1000);

    let requests = server.state().requests();
    let posts: Vec<_> = requests.iter().filter(|r| r.method == "POST").collect();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0].path, "/tempo/4/worklogs");
    assert_eq!(
        request_json(posts[0]),
        serde_json::json!({
            "issueId": id,
            "authorAccountId": ME_ID,
            "startDate": "2026-12-17",
            "startTime": "15:05:00",
            "timeSpentSeconds": 3900,
            "description": "Webhook retry backoff"
        })
    );
    let stored = server.state().worklogs();
    assert!(stored.iter().any(|w| w["tempoWorklogId"].as_u64() == created.tempo_id.parse::<u64>().ok()));
    server.stop().await;
}

#[tokio::test]
async fn does_not_retry_a_failed_create() {
    let (server, client) = start().await;
    let id = issue_id(&server, "HAL-11");
    let input = quay_tempo::NewWorklog {
        issue_id: id,
        author_account_id: ME_ID.to_owned(),
        start_date: "2026-12-17".to_owned(),
        start_time: "09:00:00".to_owned(),
        time_spent_seconds: 900,
        description: "Should not duplicate".to_owned(),
    };
    let before = server.state().worklogs().len();
    server.state().clear_requests();
    server.state().fail_next(Failure::ServerError, 1);
    let err = client.create_worklog(input.clone()).await.unwrap_err();
    match err {
        TempoError::Http { status: 500, message } => assert_eq!(message, "Internal server error"),
        other => panic!("expected 500, got {other:?}"),
    }
    let posts = server.state().requests().into_iter().filter(|r| r.method == "POST").count();
    assert_eq!(posts, 1, "a failed POST must not be retried");
    assert_eq!(server.state().worklogs().len(), before);

    // Rate limits are the one retry: the request was refused before writing.
    server.state().clear_requests();
    server.state().fail_next(Failure::RateLimited { retry_after_secs: 0 }, 1);
    let created = client.create_worklog(input).await.unwrap();
    assert_eq!(created.duration_seconds, 900);
    let posts = server.state().requests().into_iter().filter(|r| r.method == "POST").count();
    assert_eq!(posts, 2);
    server.stop().await;
}

#[tokio::test]
async fn create_errors_are_readable_and_auth_failures_are_auth() {
    let (server, client) = start().await;
    let err = client
        .create_worklog(quay_tempo::NewWorklog {
            issue_id: 999_999,
            author_account_id: ME_ID.to_owned(),
            start_date: "2026-12-17".to_owned(),
            start_time: "09:00:00".to_owned(),
            time_spent_seconds: 900,
            description: "Nope".to_owned(),
        })
        .await
        .unwrap_err();
    match err {
        TempoError::Http { status: 400, message } => {
            assert!(message.contains("Issue with id 999999 does not exist"), "{message}");
        }
        other => panic!("expected 400, got {other:?}"),
    }

    let bad = TempoClient::new(&server.tempo_base_url(), &SecretString::from("wrong")).unwrap();
    let err = bad
        .create_worklog(quay_tempo::NewWorklog {
            issue_id: issue_id(&server, "HAL-12"),
            author_account_id: ME_ID.to_owned(),
            start_date: "2026-12-17".to_owned(),
            start_time: "09:00:00".to_owned(),
            time_spent_seconds: 900,
            description: "No".to_owned(),
        })
        .await
        .unwrap_err();
    assert!(matches!(err, TempoError::Auth));
    server.stop().await;
}
