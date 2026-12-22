#![allow(clippy::expect_used, clippy::unwrap_used)]
use std::time::Duration;

use chrono::{TimeZone, Utc};
use quay_core::ExternalKind;
use quay_integrations::github::{GitHubClient, GitHubError};
use quay_integrations::google::{
    GoogleClient, GoogleError, Loopback, PendingOAuth, Pkce, TASKS_SCOPE, authorize_url, exchange_code,
    refresh_access_token,
};
use quay_integrations::ical::CalendarClient;
use quay_mock::{
    CALENDAR_SECRET, Failure, Fixtures, GITHUB_LOGIN, GITHUB_TOKEN, GOOGLE_ACCESS_TOKEN_1,
    GOOGLE_REFRESH_TOKEN, MockServer,
};
use secrecy::{ExposeSecret, SecretString};
use tokio::time::Instant;

async fn server() -> MockServer {
    MockServer::start(Fixtures::standard(1_797_525_667_118)).await.expect("mock server starts")
}

fn token(value: &str) -> SecretString {
    SecretString::from(value.to_owned())
}

#[tokio::test]
async fn github_verifies_and_normalises_commits_and_pull_requests() {
    let server = server().await;
    let client = GitHubClient::with_base(&format!("{}/github", server.base_url()), &token(GITHUB_TOKEN))
        .expect("client builds");
    let user = client.verify().await.expect("verify works");
    assert_eq!(user.login, GITHUB_LOGIN);

    let items = client.activity(GITHUB_LOGIN, "2026-12-14", "2026-12-18").await.expect("activity");
    assert_eq!(items.iter().filter(|i| i.kind == ExternalKind::Commit).count(), 3);
    assert_eq!(items.iter().filter(|i| i.kind == ExternalKind::PullRequestOpened).count(), 2);
    assert_eq!(items.iter().filter(|i| i.kind == ExternalKind::PullRequestMerged).count(), 1);
    assert_eq!(items.iter().filter(|i| i.kind == ExternalKind::PullRequestReviewed).count(), 1);
    let first_commit = items.iter().find(|i| i.kind == ExternalKind::Commit).expect("commit");
    assert_eq!(first_commit.title, "Fix pallet scanner sync retry");
    assert_eq!(first_commit.repo.as_deref(), Some("halden/portal"));
    assert!(first_commit.url.as_deref().unwrap_or("").contains("/commit/"));
    let merged = items.iter().find(|i| i.kind == ExternalKind::PullRequestMerged).expect("merged pull");
    assert_eq!(merged.number, Some(231));
    assert!(items.windows(2).all(|w| w[0].at <= w[1].at));

    let requests = server.state().requests();
    let queries: Vec<&str> = requests
        .iter()
        .filter(|r| r.path == "/github/search/commits")
        .filter_map(|r| r.query.split('&').find_map(|p| p.strip_prefix("q=")))
        .collect();
    assert_eq!(queries.first().copied(), Some("author%3Asam-okafor+committer-date%3A2026-12-14..2026-12-18"));
    assert!(requests.iter().any(|r| r.path == "/github/search/issues"));
    assert!(requests.iter().any(|r| r.query.contains("type%3Apr")));

    let bad = GitHubClient::with_base(&format!("{}/github", server.base_url()), &token("wrong"))
        .expect("client builds");
    assert!(matches!(bad.verify().await, Err(GitHubError::Auth)));
    server.stop().await;
}

#[tokio::test]
async fn github_respects_retry_after_on_rate_limit() {
    let server = server().await;
    let client = GitHubClient::with_base(&format!("{}/github", server.base_url()), &token(GITHUB_TOKEN))
        .expect("client builds");
    server.state().fail_next(Failure::RateLimited { retry_after_secs: 0 }, 1);
    let started = Instant::now();
    let user = client.verify().await.expect("retries after 429");
    assert_eq!(user.login, GITHUB_LOGIN);
    assert_eq!(server.state().requests().iter().filter(|r| r.path == "/github/user").count(), 2);
    assert!(started.elapsed() < Duration::from_secs(5));
    server.stop().await;
}

#[tokio::test]
async fn calendar_fetches_parses_and_expands_the_mock_feed() {
    let server = server().await;
    let url = format!("{}/calendar/{}/basic.ics", server.base_url(), CALENDAR_SECRET);
    let client = CalendarClient::new(&token(&url)).expect("client builds");
    let name = client.verify().await.expect("feed validates");
    assert_eq!(name.as_deref(), Some("Work"));

    let items = client.events("2026-12-14", "2026-12-18", chrono_tz::Europe::London).await.expect("events");
    let london = chrono_tz::Europe::London;
    let at = |y, m, d, h, min| {
        london.with_ymd_and_hms(y, m, d, h, min, 0).single().expect("valid local time").timestamp_millis()
    };

    let standups: Vec<_> = items.iter().filter(|i| i.title.starts_with("Daily standup")).collect();
    assert_eq!(standups.len(), 4);
    assert_eq!(standups[0].at, at(2026, 12, 14, 9, 30));
    assert_eq!(standups[1].at, at(2026, 12, 15, 9, 30));
    // 16 December is excluded by EXDATE; 17 December is overridden to 10:00.
    assert_eq!(standups[2].title, "Daily standup moved");
    assert_eq!(standups[2].at, at(2026, 12, 17, 10, 0));
    assert_eq!(standups[3].at, at(2026, 12, 18, 9, 30));

    let offsite = items.iter().find(|i| i.title == "Team offsite").expect("offsite");
    assert!(offsite.all_day);
    assert_eq!(offsite.at, 1_797_552_000_000);
    assert_eq!(offsite.end, Some(1_797_638_400_000));

    let ny = items.iter().find(|i| i.title == "Client call New York").expect("NY call");
    // 09:00 EST is 14:00 UTC.
    assert_eq!(ny.at, Utc.with_ymd_and_hms(2026, 12, 15, 14, 0, 0).single().unwrap().timestamp_millis());
    assert!(
        items
            .iter()
            .all(|i| i.kind == ExternalKind::Event && i.source == quay_core::ExternalSource::Calendar)
    );
    server.stop().await;
}

#[tokio::test]
async fn calendar_rejects_a_feed_that_is_not_a_calendar() {
    let server = server().await;
    let url = format!("{}/calendar/wrong/basic.ics", server.base_url());
    let client = CalendarClient::new(&token(&url)).expect("client builds");
    assert!(matches!(client.verify().await, Err(quay_integrations::ical::IcalError::Http(404))));
    server.stop().await;
}

#[tokio::test]
async fn oauth_loopback_handles_redirect_state_mismatch_timeout_and_exchange() {
    let server = server().await;
    let auth_url = format!("{}/oauth2/auth", server.base_url());
    let token_url = format!("{}/oauth2/token", server.base_url());

    // Full flow: the simulated browser hits the loopback listener.
    let pending = PendingOAuth::start("client-1", &auth_url, TASKS_SCOPE).await.expect("pending");
    let redirect = pending.loopback.redirect_uri.clone();
    assert!(redirect.starts_with("http://127.0.0.1:"));
    assert!(pending.url.query_pairs().any(|(k, v)| k == "code_challenge_method" && v == "S256"));
    assert!(pending.url.query_pairs().any(|(k, _)| k == "code_challenge"));
    let state = pending.state.clone();
    let http = reqwest::Client::new();
    let browser = tokio::spawn(async move {
        let url = format!("{redirect}/?code=mock-google-code&state={state}");
        let res = reqwest::get(url).await.expect("redirect hits listener");
        assert_eq!(res.status(), 200);
        let body = res.text().await.expect("body");
        assert!(body.contains("close this tab"));
    });
    let grant = pending
        .exchange(&http, &token_url, "client-1", None, Duration::from_secs(2))
        .await
        .expect("exchange succeeds");
    browser.await.expect("browser task");
    assert_eq!(grant.access_token.expose_secret(), GOOGLE_ACCESS_TOKEN_1);
    assert_eq!(
        grant.refresh_token.as_ref().map(|t| t.expose_secret().to_owned()).as_deref(),
        Some(GOOGLE_REFRESH_TOKEN)
    );
    let requests = server.state().requests();
    let token_req = requests.iter().find(|r| r.path == "/oauth2/token").expect("token request");
    assert!(token_req.body.contains("grant_type=authorization_code"));
    assert!(token_req.body.contains("code_verifier="));
    assert!(token_req.body.contains("code=mock-google-code"));
    assert!(!token_req.body.contains("client_secret="));

    // Two failed attempts are deliberately rejected.
    let bad_code =
        exchange_code(&http, &token_url, "client-1", None, "http://127.0.0.1:1", "wrong", "v").await;
    assert!(matches!(bad_code, Err(GoogleError::SignInAgain)));

    // State mismatch: answered, then the listener is closed.
    let listener = Loopback::bind().await.expect("bind");
    let redirect = listener.redirect_uri.clone();
    let browser = tokio::spawn(async move {
        let res = reqwest::get(format!("{redirect}/?code=x&state=wrong")).await.expect("hit");
        assert_eq!(res.status(), 400);
    });
    let result = listener.wait_for_code("expected", Duration::from_secs(2)).await;
    assert!(matches!(result, Err(GoogleError::StateMismatch)));
    browser.await.expect("browser task");

    // Timeout.
    let listener = Loopback::bind().await.expect("bind");
    let started = Instant::now();
    let result = listener.wait_for_code("expected", Duration::from_millis(60)).await;
    assert!(matches!(result, Err(GoogleError::Timeout)));
    assert!(started.elapsed() < Duration::from_secs(2));

    // Denied.
    let listener = Loopback::bind().await.expect("bind");
    let redirect = listener.redirect_uri.clone();
    let browser = tokio::spawn(async move {
        let _ = reqwest::get(format!("{redirect}/?error=access_denied&state=st")).await;
    });
    let result = listener.wait_for_code("st", Duration::from_secs(2)).await;
    assert!(matches!(result, Err(GoogleError::Cancelled)));
    browser.await.expect("browser task");

    // PKCE pieces compose independently.
    let pkce = Pkce::generate();
    let url =
        authorize_url(&auth_url, "client-1", "http://127.0.0.1:1234", TASKS_SCOPE, "st", &pkce.challenge)
            .expect("url");
    assert_eq!(url.path(), "/oauth2/auth");
    server.stop().await;
}

#[tokio::test]
async fn oauth_sends_the_client_secret_when_set_for_exchange_and_refresh() {
    let server = server().await;
    let base = server.base_url();
    let token_url = format!("{base}/oauth2/token");
    let auth_url = format!("{base}/oauth2/auth");
    let http = reqwest::Client::new();
    let secret = token("desktop-client-secret");

    // Full loopback flow with a client secret: PKCE stays and the secret is sent.
    let pending = PendingOAuth::start("client-1", &auth_url, TASKS_SCOPE).await.expect("pending");
    let redirect = pending.loopback.redirect_uri.clone();
    let state = pending.state.clone();
    let browser = tokio::spawn(async move {
        let url = format!("{redirect}/?code=mock-google-code&state={state}");
        let res = reqwest::get(url).await.expect("redirect hits listener");
        assert_eq!(res.status(), 200);
    });
    let grant = pending
        .exchange(&http, &token_url, "client-1", Some(&secret), Duration::from_secs(2))
        .await
        .expect("exchange with client secret succeeds");
    browser.await.expect("browser task");
    assert!(!grant.access_token.expose_secret().is_empty());
    let requests = server.state().requests();
    let exchange = requests.iter().find(|r| r.path == "/oauth2/token").expect("token request");
    assert!(exchange.body.contains("client_secret=desktop-client-secret"));
    assert!(exchange.body.contains("code_verifier="));
    assert!(exchange.body.contains("code=mock-google-code"));

    // Refresh sends the secret too, and leaves it out when none is set.
    server.state().clear_requests();
    let refreshed =
        refresh_access_token(&http, &token_url, "client-1", Some(&secret), &token(GOOGLE_REFRESH_TOKEN))
            .await
            .expect("refresh with client secret succeeds");
    assert!(!refreshed.access_token.expose_secret().is_empty());
    let requests = server.state().requests();
    let refresh = requests.iter().find(|r| r.path == "/oauth2/token").expect("refresh request");
    assert!(refresh.body.contains("client_secret=desktop-client-secret"));
    assert!(refresh.body.contains("grant_type=refresh_token"));

    server.state().clear_requests();
    refresh_access_token(&http, &token_url, "client-1", None, &token(GOOGLE_REFRESH_TOKEN))
        .await
        .expect("refresh without client secret succeeds");
    let requests = server.state().requests();
    let refresh = requests.iter().find(|r| r.path == "/oauth2/token").expect("refresh request");
    assert!(!refresh.body.contains("client_secret="));

    // GoogleClient refresh with a secret: the background refresh includes it.
    server.state().clear_requests();
    let client = GoogleClient::with_endpoints(
        &format!("{base}/tasks/v1"),
        &token_url,
        "client-1",
        Some(&secret),
        &token(GOOGLE_REFRESH_TOKEN),
    )
    .expect("client builds");
    client.lists().await.expect("lists load");
    let requests = server.state().requests();
    let token_req = requests.iter().find(|r| r.path == "/oauth2/token").expect("token request");
    assert!(token_req.body.contains("client_secret=desktop-client-secret"));

    // Whitespace-only secrets count as unset.
    server.state().clear_requests();
    let blank = token("   ");
    refresh_access_token(&http, &token_url, "client-1", Some(&blank), &token(GOOGLE_REFRESH_TOKEN))
        .await
        .expect("refresh with blank secret succeeds");
    let requests = server.state().requests();
    let refresh = requests.iter().find(|r| r.path == "/oauth2/token").expect("refresh request");
    assert!(!refresh.body.contains("client_secret="));
    server.stop().await;
}

#[tokio::test]
async fn google_tasks_lists_paging_refresh_write_and_revoked_token() {
    let server = server().await;
    let base = server.base_url();
    let client = GoogleClient::with_endpoints(
        &format!("{base}/tasks/v1"),
        &format!("{base}/oauth2/token"),
        "client-1",
        None,
        &token(GOOGLE_REFRESH_TOKEN),
    )
    .expect("client builds");

    // No access token yet, so the first call refreshes automatically.
    let lists = client.lists().await.expect("lists pages");
    assert_eq!(lists.len(), 2);
    assert_eq!(lists[0].title, "My tasks");
    assert_eq!(lists[1].title, "Work");
    let requests = server.state().requests();
    assert_eq!(requests.iter().filter(|r| r.path == "/oauth2/token").count(), 1);
    assert_eq!(requests.iter().filter(|r| r.path == "/tasks/v1/users/@me/lists").count(), 2);
    assert!(requests.iter().any(|r| r.query.contains("pageToken=lists-1")));

    // A valid access token avoids another refresh.
    let before = server.state().requests().iter().filter(|r| r.path == "/oauth2/token").count();
    client.set_access_token(token(GOOGLE_ACCESS_TOKEN_1), Utc::now().timestamp_millis() + 3_600_000).await;
    let tasks = client.tasks("list-1", false).await.expect("tasks page");
    assert_eq!(tasks.len(), 4);
    assert_eq!(tasks[0].title, "Send weekly report");
    assert!(tasks[0].notes.as_deref().unwrap_or("").contains("depot scanner"));
    assert_eq!(tasks[0].due, Some(1_797_552_000_000));
    assert!(!tasks.iter().any(|t| t.id == "t5"), "completed tasks are hidden by default");
    let after = server.state().requests().iter().filter(|r| r.path == "/oauth2/token").count();
    assert_eq!(before, after, "fresh access token is reused");
    let requests = server.state().requests();
    assert_eq!(requests.iter().filter(|r| r.path == "/tasks/v1/lists/list-1/tasks").count(), 2);
    assert!(requests.iter().any(|r| r.query.contains("showCompleted=false")));

    // showCompleted includes completed tasks, paging through all of them.
    let all = client.tasks("list-1", true).await.expect("all tasks");
    assert_eq!(all.len(), 5);
    assert!(all.iter().any(|t| t.id == "t5" && t.completed));

    // Expired access token triggers a refresh before the next request.
    let before = server.state().requests().iter().filter(|r| r.path == "/oauth2/token").count();
    client.set_access_token(token(GOOGLE_ACCESS_TOKEN_1), Utc::now().timestamp_millis() - 5_000).await;
    let tasks = client.tasks("list-2", false).await.expect("tasks");
    assert_eq!(tasks.len(), 1);
    let after = server.state().requests().iter().filter(|r| r.path == "/oauth2/token").count();
    assert_eq!(after, before + 1);

    // Complete and uncomplete each send exactly one PATCH.
    server.state().clear_requests();
    let done = client.set_completed("list-1", "t1", true).await.expect("complete");
    assert!(done.completed);
    assert_eq!(server.state().google_task_status("list-1", "t1").as_deref(), Some("completed"));
    let undone = client.set_completed("list-1", "t1", false).await.expect("uncomplete");
    assert!(!undone.completed);
    assert_eq!(server.state().google_task_status("list-1", "t1").as_deref(), Some("needsAction"));
    let patches: Vec<_> = server.state().requests().into_iter().filter(|r| r.method == "PATCH").collect();
    assert_eq!(patches.len(), 2);
    assert!(patches[0].body.contains("\"status\":\"completed\""));
    assert!(patches[1].body.contains("\"status\":\"needsAction\""));

    // A 500 is not retried: one PATCH goes out and the error is returned.
    server.state().clear_requests();
    server.state().fail_next(Failure::ServerError, 1);
    let failed = client.set_completed("list-1", "t2", true).await;
    assert!(matches!(failed, Err(GoogleError::Http { status: 500, .. })));
    assert_eq!(
        server.state().requests().into_iter().filter(|r| r.method == "PATCH").count(),
        1,
        "no retry on 5xx"
    );
    assert_eq!(server.state().google_task_status("list-1", "t2"), None);

    // A revoked refresh token asks for sign-in again without calling Tasks.
    server.state().clear_requests();
    let revoked = GoogleClient::with_endpoints(
        &format!("{base}/tasks/v1"),
        &format!("{base}/oauth2/token"),
        "client-1",
        None,
        &token("revoked"),
    )
    .expect("client builds");
    let result = revoked.lists().await;
    assert!(matches!(result, Err(GoogleError::SignInAgain)));
    assert!(server.state().requests().iter().all(|r| r.path == "/oauth2/token"));
    server.stop().await;
}
