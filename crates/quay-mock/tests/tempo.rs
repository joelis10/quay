mod common;

use std::collections::BTreeSet;

use common::*;
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};

const TODAY: &str = "2026-12-17";
const YESTERDAY: &str = "2026-12-16";
const TWENTY_DAYS_AGO: &str = "2026-11-27";
const HEAVY_DAY: &str = "2026-12-07";

#[tokio::test]
async fn list_worklogs_by_date_range_and_shape() {
    let server = standard_server().await;
    let client = client();
    let base = server.base_url();

    let (status, page) = tempo_json(
        &client,
        &server,
        Method::GET,
        &format!("/tempo/4/worklogs/user/me-0001?from={TODAY}&to={TODAY}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page["self"], format!("{base}/tempo/4/worklogs/user/me-0001"));
    assert_eq!(page["metadata"]["count"], 6);
    assert_eq!(page["metadata"]["offset"], 0);
    assert_eq!(page["metadata"]["limit"], 50);
    assert!(page["metadata"].get("next").is_none());
    let results = page["results"].as_array().unwrap();
    assert_eq!(results.len(), 6);
    let mut total_seconds = 0;
    for worklog in results {
        assert_eq!(worklog["startDate"], TODAY);
        assert_eq!(worklog["author"]["accountId"], "me-0001");
        assert_eq!(worklog["author"]["self"], format!("{base}/tempo/4/users/me-0001"));
        assert_eq!(
            worklog["self"],
            format!("{base}/tempo/4/worklogs/{}", worklog["tempoWorklogId"].as_u64().unwrap())
        );
        assert!(worklog["tempoWorklogId"].is_u64());
        assert!(worklog["issue"]["id"].is_u64());
        assert_eq!(worklog["issue"]["self"], format!("{base}/rest/api/3/issue/{}", worklog["issue"]["id"]));
        assert_eq!(worklog["billableSeconds"], worklog["timeSpentSeconds"]);
        assert!(worklog["startTime"].as_str().unwrap().len() == 8);
        assert!(worklog["createdAt"].as_str().unwrap().ends_with('Z'));
        assert!(worklog["updatedAt"].as_str().unwrap().ends_with('Z'));
        assert_eq!(worklog["attributes"]["values"], json!([]));
        assert!(worklog["attributes"]["self"].as_str().unwrap().ends_with("/attributes"));
        total_seconds += worklog["timeSpentSeconds"].as_u64().unwrap();
    }
    assert_eq!(total_seconds, 2700 + 2400 + 1800 + 3000 + 2100 + 1500);

    // Today's entries are ordered by startTime.
    let times: Vec<&str> = results.iter().map(|w| w["startTime"].as_str().unwrap()).collect();
    assert!(times.windows(2).all(|pair| pair[0] <= pair[1]));

    // Full range includes today plus earlier days.
    let (status, all) = tempo_json(
        &client,
        &server,
        Method::GET,
        &format!("/tempo/4/worklogs/user/me-0001?from={TWENTY_DAYS_AGO}&to={TODAY}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(all["metadata"]["count"], 15);
    assert_eq!(all["results"].as_array().unwrap().len(), 15);
    let all_ids: BTreeSet<u64> =
        all["results"].as_array().unwrap().iter().map(|w| w["tempoWorklogId"].as_u64().unwrap()).collect();
    assert_eq!(all_ids.len(), 15);
    let all_entries = all["results"].as_array().unwrap();
    assert!(all_entries.windows(2).all(|pair| {
        let a = (pair[0]["startDate"].as_str().unwrap(), pair[0]["startTime"].as_str().unwrap());
        let b = (pair[1]["startDate"].as_str().unwrap(), pair[1]["startTime"].as_str().unwrap());
        a <= b
    }));

    // Only yesterday's entries.
    let (status, yesterday) = tempo_json(
        &client,
        &server,
        Method::GET,
        &format!("/tempo/4/worklogs/user/me-0001?from={YESTERDAY}&to={YESTERDAY}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let yesterday_entries = yesterday["results"].as_array().unwrap();
    assert_eq!(yesterday_entries.len(), 2);
    assert!(yesterday_entries.iter().all(|w| w["startDate"] == YESTERDAY));
    let today_ids: BTreeSet<u64> = results.iter().map(|w| w["tempoWorklogId"].as_u64().unwrap()).collect();
    assert!(yesterday_entries.iter().all(|w| !today_ids.contains(&w["tempoWorklogId"].as_u64().unwrap())));

    // Another user has no worklogs in the standard fixtures.
    let (status, empty) = tempo_json(
        &client,
        &server,
        Method::GET,
        &format!("/tempo/4/worklogs/user/priya-0002?from={TWENTY_DAYS_AGO}&to={TODAY}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty["metadata"]["count"], 0);
    assert_eq!(empty["results"], json!([]));

    server.stop().await;
}

#[tokio::test]
async fn list_worklogs_paging_follows_next_url() {
    let server = standard_server().await;
    let client = client();

    let mut url =
        format!("/tempo/4/worklogs/user/me-0001?from={TWENTY_DAYS_AGO}&to={TODAY}&offset=0&limit=4");
    let mut collected = Vec::new();
    let mut pages = 0;
    loop {
        let (status, page) = tempo_json(&client, &server, Method::GET, &url, None).await;
        assert_eq!(status, StatusCode::OK);
        pages += 1;
        let results = page["results"].as_array().unwrap();
        assert_eq!(page["metadata"]["count"], results.len());
        assert_eq!(page["metadata"]["limit"], 4);
        assert!(results.len() <= 4);
        for worklog in results {
            collected.push(worklog["tempoWorklogId"].as_u64().unwrap());
        }
        match page["metadata"].get("next").and_then(Value::as_str) {
            Some(next) => {
                assert!(next.starts_with(&server.tempo_base_url()));
                url = next.to_string();
            }
            None => break,
        }
    }
    assert_eq!(pages, 4);
    assert_eq!(collected.len(), 15);
    let unique: BTreeSet<u64> = collected.iter().copied().collect();
    assert_eq!(unique.len(), 15);

    // Bad date filters are rejected with Tempo's error shape.
    let (status, error) =
        tempo_json(&client, &server, Method::GET, "/tempo/4/worklogs/user/me-0001?from=2026-12-17", None)
            .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error["errors"][0]["message"].is_string());
    let (status, _) = tempo_json(
        &client,
        &server,
        Method::GET,
        "/tempo/4/worklogs/user/me-0001?from=17-12-2026&to=2026-12-17",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = tempo_json(
        &client,
        &server,
        Method::GET,
        "/tempo/4/worklogs/user/me-0001?from=2026-12-18&to=2026-12-17",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    server.stop().await;
}

#[tokio::test]
async fn worst_case_has_11h05m_day_with_overlaps_and_four_minute_entry() {
    let server = worst_server().await;
    let client = client();
    let (status, page) = tempo_json(
        &client,
        &server,
        Method::GET,
        &format!("/tempo/4/worklogs/user/me-0001?from={HEAVY_DAY}&to={HEAVY_DAY}&limit=100"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let results = page["results"].as_array().unwrap();
    assert_eq!(results.len(), 6);
    let total: u64 = results.iter().map(|w| w["timeSpentSeconds"].as_u64().unwrap()).sum();
    assert_eq!(total, 11 * 3600 + 5 * 60);
    assert_eq!(total, 39_900);
    assert!(results.iter().any(|w| w["timeSpentSeconds"] == 240));

    // Overlapping entries exist: a later entry starts before an earlier one ends.
    let mut spans: Vec<(u64, u64)> = results
        .iter()
        .map(|w| {
            let start = w["startTime"].as_str().unwrap();
            let seconds_of_day = |time: &str| -> u64 {
                let mut parts = time.split(':').map(|part| part.parse::<u64>().unwrap());
                parts.next().unwrap() * 3600 + parts.next().unwrap() * 60 + parts.next().unwrap()
            };
            let begin = seconds_of_day(start);
            (begin, begin + w["timeSpentSeconds"].as_u64().unwrap())
        })
        .collect();
    spans.sort();
    let overlaps = spans.windows(2).any(|pair| pair[1].0 < pair[0].1);
    assert!(overlaps);

    // At least 5 worklogs for "me" today in worst case too.
    let (_, today) = tempo_json(
        &client,
        &server,
        Method::GET,
        &format!("/tempo/4/worklogs/user/me-0001?from={TODAY}&to={TODAY}&limit=100"),
        None,
    )
    .await;
    assert!(today["results"].as_array().unwrap().len() >= 5);

    server.stop().await;
}

#[tokio::test]
async fn create_update_delete_worklogs() {
    let server = standard_server().await;
    let state = server.state();
    let client = client();
    let base = server.base_url();
    let hal1_id: u64 = state.issue("HAL-1").unwrap()["id"].as_str().unwrap().parse().unwrap();
    let brt1_id: u64 = state.issue("BRT-1").unwrap()["id"].as_str().unwrap().parse().unwrap();
    assert_eq!(hal1_id, 10001);
    let initial_worklogs = state.worklogs().len();
    assert_eq!(initial_worklogs, 15);

    state.set_now(NOW + 10 * 60_000);
    let (status, created) = tempo_json(
        &client,
        &server,
        Method::POST,
        "/tempo/4/worklogs",
        Some(&json!({
            "issueId": hal1_id,
            "timeSpentSeconds": 1800,
            "startDate": TODAY,
            "startTime": "16:00:00",
            "description": "Pairing on scanner sync fix",
            "authorAccountId": "me-0001"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "create failed: {created}");
    let id = created["tempoWorklogId"].as_u64().unwrap();
    assert_eq!(created["self"], format!("{base}/tempo/4/worklogs/{id}"));
    assert_eq!(created["issue"]["id"], hal1_id);
    assert_eq!(created["issue"]["self"], format!("{base}/rest/api/3/issue/{hal1_id}"));
    assert_eq!(created["timeSpentSeconds"], 1800);
    assert_eq!(created["billableSeconds"], 1800);
    assert_eq!(created["startDate"], TODAY);
    assert_eq!(created["startTime"], "16:00:00");
    assert_eq!(created["description"], "Pairing on scanner sync fix");
    assert_eq!(created["createdAt"], "2026-12-17T16:51:07Z");
    assert_eq!(created["updatedAt"], "2026-12-17T16:51:07Z");
    assert_eq!(created["author"]["accountId"], "me-0001");
    assert_eq!(created["attributes"]["values"], json!([]));

    assert_eq!(state.worklogs().len(), initial_worklogs + 1);
    let (_, today) = tempo_json(
        &client,
        &server,
        Method::GET,
        &format!("/tempo/4/worklogs/user/me-0001?from={TODAY}&to={TODAY}"),
        None,
    )
    .await;
    assert_eq!(today["metadata"]["count"], 7);
    assert!(today["results"].as_array().unwrap().iter().any(|w| w["tempoWorklogId"] == id));

    // startTime and description are optional.
    let (status, minimal) = tempo_json(
        &client,
        &server,
        Method::POST,
        "/tempo/4/worklogs",
        Some(&json!({
            "issueId": brt1_id,
            "timeSpentSeconds": 600,
            "startDate": TODAY,
            "authorAccountId": "me-0001"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(minimal["startTime"], "09:00:00");
    assert_eq!(minimal["description"], "");
    let minimal_id = minimal["tempoWorklogId"].as_u64().unwrap();
    let response =
        tempo(&client, &server, Method::DELETE, &format!("/tempo/4/worklogs/{minimal_id}"), None).await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);

    // Update.
    state.set_now(NOW + 20 * 60_000);
    let (status, updated) = tempo_json(
        &client,
        &server,
        Method::PUT,
        &format!("/tempo/4/worklogs/{id}"),
        Some(&json!({
            "issueId": hal1_id,
            "timeSpentSeconds": 3600,
            "startDate": TODAY,
            "startTime": "16:00:00",
            "description": "Pairing on scanner sync fix (extended)",
            "authorAccountId": "me-0001"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "update failed: {updated}");
    assert_eq!(updated["tempoWorklogId"], id);
    assert_eq!(updated["timeSpentSeconds"], 3600);
    assert_eq!(updated["billableSeconds"], 3600);
    assert_eq!(updated["description"], "Pairing on scanner sync fix (extended)");
    assert_eq!(updated["createdAt"], "2026-12-17T16:51:07Z");
    assert_eq!(updated["updatedAt"], "2026-12-17T17:01:07Z");

    // Delete.
    let response = tempo(&client, &server, Method::DELETE, &format!("/tempo/4/worklogs/{id}"), None).await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let (status, after) = tempo_json(
        &client,
        &server,
        Method::GET,
        &format!("/tempo/4/worklogs/user/me-0001?from={TODAY}&to={TODAY}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(after["metadata"]["count"], 6);
    assert!(!after["results"].as_array().unwrap().iter().any(|w| w["tempoWorklogId"] == id));
    assert_eq!(state.worklogs().len(), initial_worklogs);

    let (status, error) =
        tempo_json(&client, &server, Method::DELETE, &format!("/tempo/4/worklogs/{id}"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(error["errors"][0]["message"].is_string());
    let (status, _) =
        tempo_json(&client, &server, Method::DELETE, "/tempo/4/worklogs/not-a-number", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    server.stop().await;
}

#[tokio::test]
async fn worklog_validation_errors() {
    let server = standard_server().await;
    let state = server.state();
    let client = client();
    let before = state.worklogs().len();

    let valid = json!({
        "issueId": 10001,
        "timeSpentSeconds": 900,
        "startDate": TODAY,
        "startTime": "12:00:00",
        "description": "Valid",
        "authorAccountId": "me-0001"
    });

    let invalid_cases = vec![
        json!({ "issueId": 999_999, "timeSpentSeconds": 900, "startDate": TODAY, "authorAccountId": "me-0001" }),
        json!({ "issueId": 10001, "timeSpentSeconds": 0, "startDate": TODAY, "authorAccountId": "me-0001" }),
        json!({ "issueId": 10001, "timeSpentSeconds": -5, "startDate": TODAY, "authorAccountId": "me-0001" }),
        json!({ "timeSpentSeconds": 900, "startDate": TODAY, "authorAccountId": "me-0001" }),
        json!({ "issueId": 10001, "startDate": TODAY, "authorAccountId": "me-0001" }),
        json!({ "issueId": 10001, "timeSpentSeconds": 900, "startDate": "17/12/2026", "authorAccountId": "me-0001" }),
        json!({ "issueId": 10001, "timeSpentSeconds": 900, "startDate": TODAY, "startTime": "noon", "authorAccountId": "me-0001" }),
        json!({ "issueId": 10001, "timeSpentSeconds": 900, "startDate": TODAY, "authorAccountId": "ghost-9999" }),
        json!({ "issueId": 10001, "timeSpentSeconds": 900, "startDate": TODAY }),
    ];
    for case in &invalid_cases {
        let (status, error) =
            tempo_json(&client, &server, Method::POST, "/tempo/4/worklogs", Some(case)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "case {case} returned {error}");
        assert!(error["errors"][0]["message"].is_string());
    }
    assert_eq!(state.worklogs().len(), before);

    // Create one valid worklog, then check PUT validation and 404s.
    let (status, created) =
        tempo_json(&client, &server, Method::POST, "/tempo/4/worklogs", Some(&valid)).await;
    assert_eq!(status, StatusCode::OK);
    let id = created["tempoWorklogId"].as_u64().unwrap();
    let path = format!("/tempo/4/worklogs/{id}");

    let (status, error) = tempo_json(&client, &server, Method::PUT, &path, Some(&json!({ "issueId": 10001, "timeSpentSeconds": 0, "startDate": TODAY, "authorAccountId": "me-0001" }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error["errors"][0]["message"].is_string());
    let (status, _) = tempo_json(&client, &server, Method::PUT, &path, Some(&json!({ "issueId": 999_999, "timeSpentSeconds": 60, "startDate": TODAY, "authorAccountId": "me-0001" }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, error) =
        tempo_json(&client, &server, Method::PUT, "/tempo/4/worklogs/999999", Some(&valid)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(error["errors"][0]["message"].is_string());

    server.stop().await;
}
