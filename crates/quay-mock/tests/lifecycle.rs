#![allow(clippy::unwrap_used)]
mod common;

use std::time::Duration;

use common::*;
use quay_mock::{Failure, Fixtures, JIRA_EMAIL, JIRA_TOKEN, MockServer, TEMPO_TOKEN};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};

async fn get_myself(client: &reqwest::Client, server: &MockServer) -> reqwest::Response {
    client
        .get(format!("{}/rest/api/3/myself", server.base_url()))
        .basic_auth(JIRA_EMAIL, Some(JIRA_TOKEN))
        .send()
        .await
        .unwrap()
}

#[tokio::test]
async fn rate_limited_failure_has_retry_after_and_recovers() {
    let server = standard_server().await;
    let state = server.state();
    let http = client();
    state.clear_requests();
    state.fail_next(Failure::RateLimited { retry_after_secs: 7 }, 2);

    for _ in 0..2 {
        let response = get_myself(&http, &server).await;
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(response.headers().get("retry-after").unwrap(), "7");
        let body: Value = response.json().await.unwrap();
        assert_eq!(body, json!({ "errorMessages": ["Rate limit exceeded."] }));
    }

    let ok = get_myself(&http, &server).await;
    assert_eq!(ok.status(), StatusCode::OK);

    // Failures are recorded like any other request.
    let recorded = state.requests();
    assert_eq!(recorded.len(), 3);
    assert_eq!(recorded[0].method, "GET");
    assert_eq!(recorded[0].path, "/rest/api/3/myself");
    assert_eq!(recorded[1].path, "/rest/api/3/myself");

    // Tempo routes get 429 and Retry-After too.
    state.fail_next(Failure::RateLimited { retry_after_secs: 3 }, 1);
    let response = tempo(
        &http,
        &server,
        Method::GET,
        "/tempo/4/worklogs/user/me-0001?from=2026-12-17&to=2026-12-17",
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(response.headers().get("retry-after").unwrap(), "3");
    let body: Value = response.json().await.unwrap();
    assert_eq!(body, json!({ "errorMessages": ["Rate limit exceeded."] }));

    let response = tempo(
        &http,
        &server,
        Method::GET,
        "/tempo/4/worklogs/user/me-0001?from=2026-12-17&to=2026-12-17",
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);

    server.stop().await;
}

#[tokio::test]
async fn unauthorized_and_server_error_injections_use_route_shapes() {
    let server = standard_server().await;
    let state = server.state();
    let http = client();

    state.fail_next(Failure::Unauthorized, 1);
    let response = get_myself(&http, &server).await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    let body: Value = response.json().await.unwrap();
    assert_eq!(
        body,
        json!({
            "errorMessages": ["Client must be authenticated to access this resource."],
            "errors": {}
        })
    );
    assert_eq!(get_myself(&http, &server).await.status(), StatusCode::OK);

    state.fail_next(Failure::Unauthorized, 1);
    let response = tempo(&http, &server, Method::GET, "/tempo/4/worklogs/1", None).await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body, json!({ "errors": [{ "message": "Unauthorized" }] }));
    assert_eq!(get_myself(&http, &server).await.status(), StatusCode::OK);

    state.fail_next(Failure::ServerError, 1);
    let response = get_myself(&http, &server).await;
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body, json!({ "errorMessages": ["Internal server error"] }));
    assert_eq!(get_myself(&http, &server).await.status(), StatusCode::OK);

    state.fail_next(Failure::ServerError, 1);
    let response = tempo(&http, &server, Method::GET, "/tempo/4/worklogs/1", None).await;
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body, json!({ "errorMessages": ["Internal server error"] }));
    assert_eq!(get_myself(&http, &server).await.status(), StatusCode::OK);

    // Multiple queued failures apply in order and then stop.
    state.fail_next(Failure::RateLimited { retry_after_secs: 1 }, 1);
    state.fail_next(Failure::ServerError, 1);
    assert_eq!(get_myself(&http, &server).await.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(get_myself(&http, &server).await.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(get_myself(&http, &server).await.status(), StatusCode::OK);
    assert_eq!(get_myself(&http, &server).await.status(), StatusCode::OK);

    server.stop().await;
}

#[tokio::test]
async fn stop_shuts_down_server_task_and_refuses_connections() {
    let server = MockServer::start(Fixtures::standard(NOW)).await.unwrap();
    let http = client();
    assert_eq!(get_myself(&http, &server).await.status(), StatusCode::OK);
    let addr = server.base_url().strip_prefix("http://").unwrap().to_string();
    server.stop().await;

    assert!(tokio::net::TcpStream::connect(&addr).await.is_err());
    let fresh = client();
    let result = fresh
        .get(format!("http://{addr}/rest/api/3/myself"))
        .basic_auth(JIRA_EMAIL, Some(JIRA_TOKEN))
        .send()
        .await;
    assert!(result.is_err(), "request after stop must fail");
}

#[tokio::test]
async fn dropping_server_without_stop_shuts_it_down() {
    let server = MockServer::start(Fixtures::standard(NOW)).await.unwrap();
    let addr = server.base_url().strip_prefix("http://").unwrap().to_string();
    let http = client();
    assert_eq!(get_myself(&http, &server).await.status(), StatusCode::OK);
    drop(server);

    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        if tokio::net::TcpStream::connect(&addr).await.is_err() {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "server kept accepting connections after drop");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(tokio::net::TcpStream::connect(&addr).await.is_err());

    let fresh = client();
    let result = fresh
        .get(format!("http://{addr}/rest/api/3/myself"))
        .basic_auth(JIRA_EMAIL, Some(JIRA_TOKEN))
        .send()
        .await;
    assert!(result.is_err(), "request after drop must fail");
}

#[tokio::test]
async fn start_on_binds_the_requested_port_and_reports_bind_errors() {
    let probe = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = probe.local_addr().unwrap().port();
    drop(probe);

    let server = MockServer::start_on(port, Fixtures::standard(NOW)).await.unwrap();
    assert_eq!(server.base_url(), format!("http://127.0.0.1:{port}"));
    let http = client();
    assert_eq!(get_myself(&http, &server).await.status(), StatusCode::OK);
    let tempo_response = http
        .get(format!("{}/worklogs/user/me-0001?from=2026-12-17&to=2026-12-17", server.tempo_base_url()))
        .bearer_auth(TEMPO_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(tempo_response.status(), StatusCode::OK);
    server.stop().await;

    let blocker = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let busy_port = blocker.local_addr().unwrap().port();
    let result = MockServer::start_on(busy_port, Fixtures::standard(NOW)).await;
    assert!(result.is_err());
    drop(blocker);
}
