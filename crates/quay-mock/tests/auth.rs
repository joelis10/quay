mod common;

use common::*;
use quay_mock::{JIRA_EMAIL, JIRA_TOKEN, TEMPO_TOKEN};
use reqwest::StatusCode;
use serde_json::{Value, json};

#[tokio::test]
async fn jira_requires_basic_auth() {
    let server = standard_server().await;
    let client = client();
    let url = format!("{}/rest/api/3/myself", server.base_url());

    let missing = client.get(&url).send().await.unwrap();
    assert_eq!(missing.status(), StatusCode::UNAUTHORIZED);
    let body: Value = missing.json().await.unwrap();
    assert_eq!(
        body,
        json!({
            "errorMessages": ["Client must be authenticated to access this resource."],
            "errors": {}
        })
    );

    let wrong = client.get(&url).basic_auth(JIRA_EMAIL, Some("wrong-token")).send().await.unwrap();
    assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);
    let body: Value = wrong.json().await.unwrap();
    assert_eq!(body["errorMessages"][0], "Client must be authenticated to access this resource.");

    let wrong_user =
        client.get(&url).basic_auth("someone@else.example", Some(JIRA_TOKEN)).send().await.unwrap();
    assert_eq!(wrong_user.status(), StatusCode::UNAUTHORIZED);

    let ok = client.get(&url).basic_auth(JIRA_EMAIL, Some(JIRA_TOKEN)).send().await.unwrap();
    assert_eq!(ok.status(), StatusCode::OK);

    // Service Management routes share the same Jira auth check.
    let jsm = client
        .post(format!("{}/rest/servicedeskapi/request/HAL-1/comment", server.base_url()))
        .json(&json!({ "body": "hello", "public": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(jsm.status(), StatusCode::UNAUTHORIZED);

    // Every rejected request is still recorded.
    let recorded = server.state().requests();
    assert_eq!(recorded.len(), 5);
    assert_eq!(recorded[0].method, "GET");
    assert_eq!(recorded[0].path, "/rest/api/3/myself");

    server.stop().await;
}

#[tokio::test]
async fn tempo_requires_bearer_auth() {
    let server = standard_server().await;
    let client = client();
    let url = format!("{}/tempo/4/worklogs/user/me-0001?from=2026-12-17&to=2026-12-17", server.base_url());

    let missing = client.get(&url).send().await.unwrap();
    assert_eq!(missing.status(), StatusCode::UNAUTHORIZED);
    let body: Value = missing.json().await.unwrap();
    assert_eq!(body, json!({ "errors": [{ "message": "Unauthorized" }] }));

    let wrong = client.get(&url).bearer_auth("nope").send().await.unwrap();
    assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);
    let body: Value = wrong.json().await.unwrap();
    assert_eq!(body["errors"][0]["message"], "Unauthorized");

    let basic_instead = client.get(&url).basic_auth(JIRA_EMAIL, Some(JIRA_TOKEN)).send().await.unwrap();
    assert_eq!(basic_instead.status(), StatusCode::UNAUTHORIZED);

    let ok = client.get(&url).bearer_auth(TEMPO_TOKEN).send().await.unwrap();
    assert_eq!(ok.status(), StatusCode::OK);

    server.stop().await;
}

#[tokio::test]
async fn myself_and_server_info_shapes() {
    let server = standard_server().await;
    let client = client();
    let base = server.base_url();

    let (status, me) = jira_get(&client, &server, "/rest/api/3/myself").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me["accountId"], "me-0001");
    assert_eq!(me["accountType"], "atlassian");
    assert_eq!(me["emailAddress"], JIRA_EMAIL);
    assert_eq!(me["displayName"], "Alex Morgan");
    assert_eq!(me["timeZone"], "Europe/London");
    assert_eq!(me["active"], true);
    let avatar_48 = me["avatarUrls"]["48x48"].as_str().unwrap();
    let avatar_24 = me["avatarUrls"]["24x24"].as_str().unwrap();
    assert!(avatar_48.starts_with(&base));
    assert!(avatar_24.starts_with(&base));

    let (status, info) = jira_get(&client, &server, "/rest/api/3/serverInfo").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        info,
        json!({
            "baseUrl": base,
            "deploymentType": "Cloud",
            "version": "1001.0.0-SNAPSHOT",
            "serverTitle": "Jira"
        })
    );

    assert_eq!(server.tempo_base_url(), format!("{base}/tempo/4"));

    server.stop().await;
}

#[tokio::test]
async fn requests_are_recorded_and_cleared() {
    let server = standard_server().await;
    let state = server.state();
    let client = client();
    state.clear_requests();

    let (status, _) = search(&client, &server, &json!({ "jql": "project = HAL", "maxResults": 5 })).await;
    assert_eq!(status, StatusCode::OK);
    let recorded = state.requests();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].method, "POST");
    assert_eq!(recorded[0].path, "/rest/api/3/search/jql");
    assert_eq!(recorded[0].query, "");
    assert!(recorded[0].body.contains("project = HAL"));

    let (status, _) =
        jira_get(&client, &server, "/rest/api/3/search/jql?jql=project%20%3D%20HAL&maxResults=5").await;
    assert_eq!(status, StatusCode::OK);
    let recorded = state.requests();
    assert_eq!(recorded.len(), 2);
    assert_eq!(recorded[1].method, "GET");
    assert_eq!(recorded[1].path, "/rest/api/3/search/jql");
    assert!(recorded[1].query.contains("jql=project"));
    assert_eq!(recorded[1].body, "");

    let unauthorised = client.get(format!("{}/rest/api/3/myself", server.base_url())).send().await.unwrap();
    assert_eq!(unauthorised.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(state.requests().len(), 3);

    state.clear_requests();
    assert!(state.requests().is_empty());

    server.stop().await;
}
