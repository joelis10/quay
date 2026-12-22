mod common;

use std::collections::BTreeSet;

use common::*;
use quay_mock::{JIRA_EMAIL, JIRA_TOKEN};
use reqwest::StatusCode;
use serde_json::{Value, json};

fn standard_keys() -> Vec<String> {
    let mut keys = Vec::new();
    for (prefix, count) in [("HAL", 12), ("BRT", 10), ("OKA", 8), ("MFC", 5), ("INT", 11)] {
        for number in 1..=count {
            keys.push(format!("{prefix}-{number}"));
        }
    }
    keys
}

fn key_set(keys: impl IntoIterator<Item = String>) -> BTreeSet<String> {
    keys.into_iter().collect()
}

async fn keys_for(client: &reqwest::Client, server: &quay_mock::MockServer, jql: &str) -> BTreeSet<String> {
    key_set(search_keys(client, server, jql).await)
}

#[tokio::test]
async fn worst_case_big_space_pages_all_1284_issues_once() {
    let server = worst_server().await;
    let client = client();
    let mut all = Vec::new();
    let mut token: Option<String> = None;
    let mut pages = 0;
    loop {
        let mut body = json!({ "jql": "project = BIG ORDER BY key ASC", "maxResults": 100 });
        if let Some(token) = &token {
            body["nextPageToken"] = json!(token);
        }
        let (status, page) = search(&client, &server, &body).await;
        assert_eq!(status, StatusCode::OK);
        assert!(page.get("total").is_none(), "search/jql must not return a total");
        let issues = page["issues"].as_array().unwrap();
        pages += 1;
        let is_last = page["isLast"].as_bool().unwrap();
        if is_last {
            assert!(page.get("nextPageToken").is_none());
            assert_eq!(issues.len(), 84);
        } else {
            assert_eq!(issues.len(), 100);
            assert_eq!(page["isLast"], false);
            token = Some(page["nextPageToken"].as_str().unwrap().to_string());
        }
        for issue in issues {
            all.push(issue["key"].as_str().unwrap().to_string());
        }
        if is_last {
            break;
        }
    }
    assert_eq!(pages, 13);
    assert_eq!(all.len(), 1284);
    let unique: BTreeSet<&String> = all.iter().collect();
    assert_eq!(unique.len(), 1284);
    let expected: Vec<String> = (1..=1284).map(|n| format!("BIG-{n}")).collect();
    assert_eq!(all, expected);

    // Default ordering is updated DESC and still returns every BIG issue once.
    let issues = search_all(&client, &server, &json!({ "jql": "project = BIG", "maxResults": 100 })).await;
    assert_eq!(issues.len(), 1284);
    let keys: BTreeSet<String> =
        issues.iter().filter_map(|i| i["key"].as_str().map(ToString::to_string)).collect();
    assert_eq!(keys.len(), 1284);

    let (status, count) = jira_post(
        &client,
        &server,
        "/rest/api/3/search/approximate-count",
        &json!({ "jql": "project = BIG" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(count, json!({ "count": 1284 }));

    server.stop().await;
}

#[tokio::test]
async fn search_defaults_cap_and_get_paging() {
    let server = worst_server().await;
    let client = client();

    let (status, page) = search(&client, &server, &json!({ "jql": "project = BIG" })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page["issues"].as_array().unwrap().len(), 50);
    assert_eq!(page["isLast"], false);
    assert!(page["nextPageToken"].is_string());

    let (status, page) =
        search(&client, &server, &json!({ "jql": "project = BIG", "maxResults": 500 })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page["issues"].as_array().unwrap().len(), 100);

    let (status, page) = search(&client, &server, &json!({ "jql": "key = BIG-1", "maxResults": 10 })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page["issues"].as_array().unwrap().len(), 1);
    assert_eq!(page["isLast"], true);
    assert!(page.get("nextPageToken").is_none());

    // GET variant with query parameters, fields and nextPageToken.
    let url = format!("{}/rest/api/3/search/jql", server.base_url());
    let response = client
        .get(&url)
        .basic_auth(JIRA_EMAIL, Some(JIRA_TOKEN))
        .query(&[
            ("jql", "project = BIG ORDER BY key ASC"),
            ("maxResults", "5"),
            ("fields", "summary,status"),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let first: Value = response.json().await.unwrap();
    let first_keys: Vec<&str> =
        first["issues"].as_array().unwrap().iter().map(|issue| issue["key"].as_str().unwrap()).collect();
    assert_eq!(first_keys, ["BIG-1", "BIG-2", "BIG-3", "BIG-4", "BIG-5"]);
    let mut fields: Vec<&str> =
        first["issues"][0]["fields"].as_object().unwrap().keys().map(String::as_str).collect();
    fields.sort();
    assert_eq!(fields, ["status", "summary"]);
    let token = first["nextPageToken"].as_str().unwrap().to_string();

    let response = client
        .get(&url)
        .basic_auth(JIRA_EMAIL, Some(JIRA_TOKEN))
        .query(&[
            ("jql", "project = BIG ORDER BY key ASC"),
            ("maxResults", "5"),
            ("fields", "summary,status"),
            ("nextPageToken", token.as_str()),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let second: Value = response.json().await.unwrap();
    assert_eq!(second["issues"][0]["key"], "BIG-6");

    // Tampered or foreign page tokens are rejected.
    let (status, _) = search(
        &client,
        &server,
        &json!({ "jql": "project = BIG", "maxResults": 5, "nextPageToken": "not-a-token" }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) =
        search(&client, &server, &json!({ "jql": "project = HAL", "maxResults": 5, "nextPageToken": token }))
            .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    server.stop().await;
}

#[tokio::test]
async fn jql_project_key_and_user_clauses() {
    let server = standard_server().await;
    let state = server.state();
    let client = client();
    let all = standard_keys();
    let issues: Vec<Value> = all.iter().map(|key| state.issue(key).unwrap()).collect();

    let project = |value: &str| -> BTreeSet<String> {
        issues
            .iter()
            .filter(|issue| issue["fields"]["project"]["key"] == value)
            .map(|issue| issue["key"].as_str().unwrap().to_string())
            .collect()
    };
    let hal = project("HAL");
    let brt = project("BRT");
    assert_eq!(hal.len(), 12);
    assert_eq!(brt.len(), 10);
    assert_eq!(keys_for(&client, &server, "project = HAL").await, hal);
    assert_eq!(keys_for(&client, &server, "project in (HAL, BRT)").await, hal.union(&brt).cloned().collect());
    let not_hal: BTreeSet<String> = issues
        .iter()
        .filter(|issue| issue["fields"]["project"]["key"] != "HAL")
        .map(|issue| issue["key"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(keys_for(&client, &server, "project != HAL").await, not_hal);
    let not_hal_brt: BTreeSet<String> = issues
        .iter()
        .filter(|issue| !matches!(issue["fields"]["project"]["key"].as_str(), Some("HAL" | "BRT")))
        .map(|issue| issue["key"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(keys_for(&client, &server, "project not in (HAL, BRT)").await, not_hal_brt);

    assert_eq!(keys_for(&client, &server, "key = HAL-1").await, key_set(["HAL-1".to_string()]));
    assert_eq!(
        keys_for(&client, &server, "key in (HAL-1, BRT-2)").await,
        key_set(["HAL-1".to_string(), "BRT-2".to_string()])
    );

    let assignee_is = |id: Option<&str>| -> BTreeSet<String> {
        issues
            .iter()
            .filter(|issue| {
                let actual = issue["fields"]["assignee"]["accountId"].as_str();
                actual == id
            })
            .map(|issue| issue["key"].as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(keys_for(&client, &server, "assignee = currentUser()").await, assignee_is(Some("me-0001")));
    let unassigned = assignee_is(None);
    assert_eq!(unassigned.len(), 7);
    assert_eq!(keys_for(&client, &server, "assignee is EMPTY").await, unassigned);
    assert_eq!(keys_for(&client, &server, "assignee = priya-0002").await, assignee_is(Some("priya-0002")));

    let reported_by_mark: BTreeSet<String> = issues
        .iter()
        .filter(|issue| issue["fields"]["reporter"]["accountId"] == "cust-0001")
        .map(|issue| issue["key"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(keys_for(&client, &server, "reporter = cust-0001").await, reported_by_mark);

    server.stop().await;
}

#[tokio::test]
async fn jql_status_priority_label_and_text_clauses() {
    let server = standard_server().await;
    let state = server.state();
    let client = client();
    let all = standard_keys();
    let issues: Vec<Value> = all.iter().map(|key| state.issue(key).unwrap()).collect();
    let keys_where = |predicate: &dyn Fn(&Value) -> bool| -> BTreeSet<String> {
        issues
            .iter()
            .filter(|issue| predicate(issue))
            .map(|issue| issue["key"].as_str().unwrap().to_string())
            .collect()
    };

    let done = keys_where(&|issue| issue["fields"]["status"]["statusCategory"]["key"] == "done");
    let in_progress =
        keys_where(&|issue| issue["fields"]["status"]["statusCategory"]["key"] == "indeterminate");
    let todo = keys_where(&|issue| issue["fields"]["status"]["statusCategory"]["key"] == "new");
    assert_eq!(keys_for(&client, &server, "statusCategory = Done").await, done);
    assert_eq!(keys_for(&client, &server, "statusCategory = done").await, done);
    let not_done: BTreeSet<String> = issues
        .iter()
        .filter(|issue| issue["fields"]["status"]["statusCategory"]["key"] != "done")
        .map(|issue| issue["key"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(keys_for(&client, &server, "statusCategory != Done").await, not_done);
    assert_eq!(keys_for(&client, &server, "statusCategory = \"In Progress\"").await, in_progress);
    assert_eq!(keys_for(&client, &server, "statusCategory = new").await, todo);
    assert!(!done.is_empty() && !in_progress.is_empty() && !todo.is_empty());

    let waiting_support = keys_where(&|issue| issue["fields"]["status"]["name"] == "Waiting for support");
    assert_eq!(keys_for(&client, &server, "status = \"Waiting for support\"").await, waiting_support);
    let closed_statuses = keys_where(&|issue| {
        matches!(issue["fields"]["status"]["name"].as_str(), Some("Resolved" | "Closed"))
    });
    assert_eq!(keys_for(&client, &server, "status in (Resolved, Closed)").await, closed_statuses);
    assert_eq!(
        keys_for(&client, &server, "status = Pending").await,
        keys_where(&|issue| issue["fields"]["status"]["name"] == "Pending")
    );

    assert_eq!(
        keys_for(&client, &server, "labels = scanner").await,
        key_set(["HAL-1".to_string(), "HAL-10".to_string()])
    );
    let high =
        keys_where(&|issue| matches!(issue["fields"]["priority"]["name"].as_str(), Some("High" | "Highest")));
    assert_eq!(keys_for(&client, &server, "priority in (High, Highest)").await, high);
    assert_eq!(
        keys_for(&client, &server, "priority = Low").await,
        keys_where(&|issue| issue["fields"]["priority"]["name"] == "Low")
    );

    let pallet = keys_for(&client, &server, "text ~ \"pallet scanner\"").await;
    assert!(pallet.contains("HAL-1"));
    assert!(!pallet.contains("HAL-2"));
    assert_eq!(keys_for(&client, &server, "text ~ \"PALLET SCANNER\"").await, pallet);
    // Description text.
    assert!(keys_for(&client, &server, "text ~ \"footer text sits on top\"").await.contains("BRT-1"));
    // Comment text that is not in the summary or description.
    assert!(keys_for(&client, &server, "text ~ \"handheld scanners at Leeds\"").await.contains("HAL-1"));
    assert!(!keys_for(&client, &server, "text ~ \"handheld scanners at Leeds\"").await.contains("HAL-2"));
    // Comment text from an internal note is searchable too.
    assert!(!keys_for(&client, &server, "text ~ \"Customer is on the enterprise plan\"").await.is_empty());

    server.stop().await;
}

#[tokio::test]
async fn jql_date_clauses_and_relative_dates_with_set_now() {
    let server = standard_server().await;
    let state = server.state();
    let client = client();
    let all = standard_keys();
    let issues: Vec<Value> = all.iter().map(|key| state.issue(key).unwrap()).collect();
    let keys_where = |predicate: &dyn Fn(&Value) -> bool| -> BTreeSet<String> {
        issues
            .iter()
            .filter(|issue| predicate(issue))
            .map(|issue| issue["key"].as_str().unwrap().to_string())
            .collect()
    };

    let cutoff = "2026-12-17T16:00:00.000+0000";
    let updated_expected = keys_where(&|issue| issue["fields"]["updated"].as_str().unwrap() >= cutoff);
    assert!(!updated_expected.is_empty());
    assert!(updated_expected.contains("HAL-1"));
    assert!(!updated_expected.contains("HAL-3"));
    assert_eq!(keys_for(&client, &server, "updated >= \"2026-12-17 16:00\"").await, updated_expected);
    assert_eq!(keys_for(&client, &server, "updated >= 2026-12-17 16:00").await, updated_expected);
    let updated_gt_expected = keys_where(&|issue| issue["fields"]["updated"].as_str().unwrap() > cutoff);
    assert_eq!(keys_for(&client, &server, "updated > \"2026-12-17 16:00\"").await, updated_gt_expected);
    let created_expected = keys_where(&|issue| issue["fields"]["created"].as_str().unwrap() >= cutoff);
    assert_eq!(keys_for(&client, &server, "created >= \"2026-12-17 16:00\"").await, created_expected);
    let created_gt_expected = keys_where(&|issue| issue["fields"]["created"].as_str().unwrap() > cutoff);
    assert_eq!(keys_for(&client, &server, "created > \"2026-12-17 16:00\"").await, created_gt_expected);

    // Absolute-time comparisons relative to the fixed fixture clock.
    let cutoff_14d = "2026-12-03T16:41:07.118+0000";
    let expected_14d = keys_where(&|issue| issue["fields"]["updated"].as_str().unwrap() >= cutoff_14d);
    assert_eq!(keys_for(&client, &server, "updated >= -14d").await, expected_14d);
    let cutoff_3h = "2026-12-17T13:41:07.118+0000";
    let expected_3h = keys_where(&|issue| issue["fields"]["updated"].as_str().unwrap() >= cutoff_3h);
    assert_eq!(keys_for(&client, &server, "updated >= -3h").await, expected_3h);
    let cutoff_30m = "2026-12-17T16:11:07.118+0000";
    let expected_30m = keys_where(&|issue| issue["fields"]["updated"].as_str().unwrap() >= cutoff_30m);
    assert_eq!(keys_for(&client, &server, "updated >= -30m").await, expected_30m);
    assert!(expected_30m.is_subset(&expected_3h));

    // set_now moves the mock clock used by relative dates and new writes.
    let later = NOW + 2 * 3_600_000;
    state.set_now(later);
    state.add_comment("HAL-10", "me-0001", "Checking in with the vendor today", true);
    state.set_status("HAL-11", "In progress");
    let recent = keys_for(&client, &server, "updated >= -1h").await;
    assert_eq!(recent, key_set(["HAL-10".to_string(), "HAL-11".to_string()]));
    let comment_created =
        issue(&client, &server, "HAL-10").await["fields"]["updated"].as_str().unwrap().to_string();
    assert_eq!(comment_created, "2026-12-17T18:41:07.118+0000");

    state.set_now(later + 40 * 60_000);
    assert!(keys_for(&client, &server, "updated >= -30m").await.is_empty());
    assert_eq!(keys_for(&client, &server, "updated >= -1h").await, recent);
    let wider = keys_for(&client, &server, "updated >= -3h").await;
    assert!(wider.contains("HAL-10"));
    assert!(wider.contains("HAL-11"));
    assert!(!wider.contains("HAL-12"));

    state.set_now(later + 80 * 60_000);
    assert!(keys_for(&client, &server, "updated >= -1h").await.is_empty());

    server.stop().await;
}

#[tokio::test]
async fn jql_order_by_and_errors() {
    let server = standard_server().await;
    let client = client();

    let asc = search_keys(&client, &server, "project = HAL ORDER BY key ASC").await;
    let expected: Vec<String> = (1..=12).map(|n| format!("HAL-{n}")).collect();
    assert_eq!(asc, expected);
    let mut desc = search_keys(&client, &server, "project = HAL ORDER BY key DESC").await;
    desc.reverse();
    assert_eq!(desc, expected);

    let by_created = search_all(
        &client,
        &server,
        &json!({ "jql": "project = HAL ORDER BY created ASC", "maxResults": 100 }),
    )
    .await;
    let created: Vec<&str> =
        by_created.iter().map(|issue| issue["fields"]["created"].as_str().unwrap()).collect();
    assert!(created.windows(2).all(|pair| pair[0] <= pair[1]));
    assert_eq!(by_created[0]["key"], "HAL-12");

    let state = server.state();
    let by_priority = search_keys(&client, &server, "project = HAL ORDER BY priority DESC").await;
    assert_eq!(by_priority[0], "HAL-10");
    let rank = |key: &str| -> u8 {
        match state.issue(key).unwrap()["fields"]["priority"]["name"].as_str() {
            Some("Highest") => 4,
            Some("High") => 3,
            Some("Medium") => 2,
            Some("Low") => 1,
            _ => 0,
        }
    };
    let ranks: Vec<u8> = by_priority.iter().map(|key| rank(key)).collect();
    assert!(ranks.windows(2).all(|pair| pair[0] >= pair[1]));

    // Default order is updated DESC.
    let default_order =
        search_all(&client, &server, &json!({ "jql": "project = HAL", "maxResults": 100 })).await;
    let updated: Vec<&str> =
        default_order.iter().map(|issue| issue["fields"]["updated"].as_str().unwrap()).collect();
    assert!(updated.windows(2).all(|pair| pair[0] >= pair[1]));
    assert_eq!(default_order[0]["key"], "HAL-1");
    let explicit_desc = search_keys(&client, &server, "project = HAL ORDER BY updated DESC").await;
    let default_keys: Vec<String> =
        default_order.iter().map(|issue| issue["key"].as_str().unwrap().to_string()).collect();
    assert_eq!(explicit_desc, default_keys);
    let asc_updated = search_all(
        &client,
        &server,
        &json!({ "jql": "project = HAL ORDER BY updated ASC", "maxResults": 100 }),
    )
    .await;
    let asc_updated_values: Vec<&str> =
        asc_updated.iter().map(|issue| issue["fields"]["updated"].as_str().unwrap()).collect();
    assert!(asc_updated_values.windows(2).all(|pair| pair[0] <= pair[1]));

    // Unsupported JQL returns 400 with the offending clause.
    let (status, error) = search(&client, &server, &json!({ "jql": "watcher = currentUser()" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["errorMessages"][0], "Mock does not support JQL: watcher = currentUser()");
    assert_eq!(error["errors"], json!({}));

    let (status, error) =
        search(&client, &server, &json!({ "jql": "project = HAL OR sprint in openSprints()" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error["errorMessages"][0].as_str().unwrap().contains("Mock does not support JQL: sprint"));

    let (status, error) =
        search(&client, &server, &json!({ "jql": "project = HAL ORDER BY watcher DESC" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error["errorMessages"][0].as_str().unwrap().contains("ORDER BY watcher DESC"));

    let (status, _) = search(&client, &server, &json!({ "jql": "statusCategory = Nothing" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _) = jira_post(
        &client,
        &server,
        "/rest/api/3/search/approximate-count",
        &json!({ "jql": "watcher = me" }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, count) = jira_post(
        &client,
        &server,
        "/rest/api/3/search/approximate-count",
        &json!({ "jql": "project = HAL AND statusCategory != Done" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(count["count"].as_u64().unwrap() > 0);

    server.stop().await;
}

#[tokio::test]
async fn fields_filtering_and_changelog_expand() {
    let server = standard_server().await;
    let client = client();

    let (status, page) =
        search(&client, &server, &json!({ "jql": "key = HAL-1", "fields": ["summary", "status"] })).await;
    assert_eq!(status, StatusCode::OK);
    let issue = &page["issues"][0];
    assert_eq!(issue["key"], "HAL-1");
    assert!(issue["id"].is_string());
    assert!(issue["self"].is_string());
    let mut field_keys: Vec<&str> = issue["fields"].as_object().unwrap().keys().map(String::as_str).collect();
    field_keys.sort();
    assert_eq!(field_keys, ["status", "summary"]);

    let (status, page) =
        search(&client, &server, &json!({ "jql": "key = HAL-1", "fields": ["customfield_10101"] })).await;
    assert_eq!(status, StatusCode::OK);
    let request_type = &page["issues"][0]["fields"]["customfield_10101"]["requestType"];
    assert!(request_type["id"].is_string());
    assert!(request_type["name"].is_string());

    let (status, page) = search(
        &client,
        &server,
        &json!({ "jql": "key = INT-1", "fields": ["customfield_10101", "summary"] }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let fields = page["issues"][0]["fields"].as_object().unwrap();
    assert!(fields.contains_key("summary"));
    assert!(!fields.contains_key("customfield_10101"));

    let (status, page) = search(&client, &server, &json!({ "jql": "key = INT-1" })).await;
    assert_eq!(status, StatusCode::OK);
    assert!(page["issues"][0]["fields"].get("customfield_10101").is_none());

    let (status, page) = search(&client, &server, &json!({ "jql": "key = HAL-1", "fields": ["*all"] })).await;
    assert_eq!(status, StatusCode::OK);
    let fields = page["issues"][0]["fields"].as_object().unwrap();
    for expected in [
        "summary",
        "status",
        "priority",
        "assignee",
        "reporter",
        "labels",
        "resolution",
        "created",
        "updated",
        "description",
        "project",
        "issuetype",
        "customfield_10101",
    ] {
        assert!(fields.contains_key(expected), "missing {expected}");
    }

    // expand=changelog in POST search.
    let (status, page) =
        search(&client, &server, &json!({ "jql": "key = HAL-5", "expand": "changelog" })).await;
    assert_eq!(status, StatusCode::OK);
    let issue = &page["issues"][0];
    let histories = issue["changelog"]["histories"].as_array().unwrap();
    assert!(!histories.is_empty());
    assert_eq!(issue["changelog"]["startAt"], 0);
    assert_eq!(issue["changelog"]["total"], histories.len());
    assert_eq!(issue["changelog"]["maxResults"], histories.len());
    for history in histories {
        assert!(history["id"].is_string());
        assert_eq!(history["author"]["accountId"], history["author"]["accountId"].as_str().unwrap());
        assert!(history["created"].as_str().unwrap().ends_with("+0000"));
        let items = history["items"].as_array().unwrap();
        assert!(!items.is_empty());
        assert_eq!(items[0]["fieldtype"], "jira");
        for field in ["field", "from", "fromString", "to", "toString"] {
            assert!(items[0].get(field).is_some(), "missing item.{field}");
        }
    }

    let (status, page) = search(&client, &server, &json!({ "jql": "key = HAL-5" })).await;
    assert_eq!(status, StatusCode::OK);
    assert!(page["issues"][0].get("changelog").is_none());

    // expand=changelog on GET issue too.
    let (status, issue) = jira_get(&client, &server, "/rest/api/3/issue/HAL-5?expand=changelog").await;
    assert_eq!(status, StatusCode::OK);
    assert!(!issue["changelog"]["histories"].as_array().unwrap().is_empty());

    let (status, page) = search(&client, &server, &json!({ "jql": "key = HAL-1", "fields": [] })).await;
    assert_eq!(status, StatusCode::OK);
    assert!(page["issues"][0]["fields"].as_object().unwrap().is_empty());
    assert_eq!(page["issues"][0]["key"], "HAL-1");

    server.stop().await;
}

#[tokio::test]
async fn jql_groups_or_and_not() {
    let server =
        quay_mock::MockServer::start(quay_mock::Fixtures::standard(1_797_600_000_000)).await.unwrap();
    let base = server.base_url();
    let client = reqwest::Client::new();
    let count = |jql: &'static str| {
        let client = client.clone();
        let base = base.clone();
        async move {
            let r = client
                .post(format!("{base}/rest/api/3/search/approximate-count"))
                .basic_auth(quay_mock::JIRA_EMAIL, Some(quay_mock::JIRA_TOKEN))
                .json(&serde_json::json!({ "jql": jql }))
                .send()
                .await
                .unwrap();
            assert_eq!(r.status(), 200, "{jql}");
            r.json::<serde_json::Value>().await.unwrap()["count"].as_u64().unwrap()
        }
    };
    let hal = count("project = HAL").await;
    let brt = count("project = BRT").await;
    assert!(hal > 0 && brt > 0);
    assert_eq!(count("(project = HAL)").await, hal);
    assert_eq!(count("((project = HAL)) ORDER BY key ASC").await, hal);
    assert_eq!(count("project = HAL OR project = BRT").await, hal + brt);
    assert_eq!(count("(project = HAL OR project = BRT) AND NOT project = BRT").await, hal);
    assert_eq!(
        count("(project in (HAL, BRT)) AND statusCategory != Done").await,
        count("project in (HAL, BRT) AND statusCategory != Done").await
    );
    server.stop().await;
}

#[tokio::test]
async fn parent_clause_and_rank_order_serve_the_epic_children() {
    let server = standard_server().await;
    let client = client();

    let epic = issue(&client, &server, "INT-6").await;
    assert_eq!(epic["fields"]["issuetype"]["name"], "Epic");
    assert_eq!(epic["fields"]["issuetype"]["hierarchyLevel"], 1);
    assert_eq!(epic["fields"]["parent"], Value::Null);

    let children = search_all(
        &client,
        &server,
        &json!({ "jql": "parent = \"INT-6\" ORDER BY Rank ASC", "maxResults": 100 }),
    )
    .await;
    let keys: Vec<&str> = children.iter().filter_map(|child| child["key"].as_str()).collect();
    assert_eq!(keys, ["INT-7", "INT-8", "INT-9", "INT-10", "INT-11"]);
    for child in &children {
        assert_eq!(child["fields"]["issuetype"]["name"], "Task");
        assert_eq!(child["fields"]["issuetype"]["hierarchyLevel"], 0);
        assert_eq!(child["fields"]["parent"]["key"], "INT-6");
        assert_eq!(child["fields"]["parent"]["fields"]["issuetype"]["name"], "Epic");
        assert_eq!(child["fields"]["parent"]["fields"]["summary"], "Quarterly access review rollout");
    }
    assert!(children.iter().any(|child| child["fields"]["status"]["statusCategory"]["key"] == "done"));
    assert!(children.iter().any(|child| child["fields"]["status"]["statusCategory"]["key"] != "done"));
    assert!(children.iter().any(|child| child["fields"]["assignee"].is_null()));
    assert!(children.iter().any(|child| !child["fields"]["assignee"].is_null()));

    // Rank order is creation order in the mock, and DESC reverses it.
    let reversed = search_keys(&client, &server, "parent = \"INT-6\" ORDER BY Rank DESC").await;
    assert_eq!(reversed, ["INT-11", "INT-10", "INT-9", "INT-8", "INT-7"]);
    let unquoted = search_keys(&client, &server, "parent = INT-6").await;
    assert_eq!(unquoted.len(), 5);
    let listed = search_keys(&client, &server, "parent in (INT-6) ORDER BY Rank ASC").await;
    assert_eq!(listed, ["INT-7", "INT-8", "INT-9", "INT-10", "INT-11"]);
    let others = search_keys(&client, &server, "project = INT AND parent != INT-6").await;
    assert!(!others.iter().any(|key| (7..=11).contains(&key[4..].parse::<u32>().unwrap_or(0))));
    assert!(others.iter().any(|key| key == "INT-6"));

    // Rank orders all issues by creation order in the mock.
    let by_rank = search_keys(&client, &server, "project = INT ORDER BY Rank ASC").await;
    assert_eq!(
        by_rank,
        ["INT-1", "INT-2", "INT-3", "INT-4", "INT-5", "INT-6", "INT-7", "INT-8", "INT-9", "INT-10", "INT-11"]
    );

    let (status, _) = search(&client, &server, &json!({ "jql": "parent ~ INT-6" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    server.stop().await;
}

#[tokio::test]
async fn worst_case_epic_has_101_children_for_the_row_cap() {
    let server = worst_server().await;
    let client = client();
    let (status, count) = jira_post(
        &client,
        &server,
        "/rest/api/3/search/approximate-count",
        &json!({ "jql": "parent = \"BIG-1\"" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(count["count"], 101);

    let (status, page) = search(
        &client,
        &server,
        &json!({ "jql": "parent = \"BIG-1\" ORDER BY Rank ASC", "maxResults": 100 }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let issues = page["issues"].as_array().unwrap();
    assert_eq!(issues.len(), 100);
    assert_eq!(issues[0]["key"], "BIG-2");
    assert_eq!(issues[99]["key"], "BIG-101");
    assert_eq!(page["isLast"], false);
    assert!(page["nextPageToken"].is_string());
    server.stop().await;
}

#[tokio::test]
async fn jql_summary_text_last_viewed_order_and_unknown_key() {
    let server = standard_server().await;
    let client = client();

    let pallet =
        keys_for(&client, &server, r#"summary ~ "pallet*" ORDER BY lastViewed DESC, updated DESC"#).await;
    assert!(pallet.contains("HAL-1"), "summary prefix wildcard finds HAL-1: {pallet:?}");
    assert!(!pallet.is_empty());
    let upper =
        keys_for(&client, &server, r#"summary ~ "PALLET*" ORDER BY lastViewed DESC, updated DESC"#).await;
    assert_eq!(pallet, upper, "summary text search is case-insensitive");
    let both_terms =
        keys_for(&client, &server, r#"summary ~ "pallet scanner" ORDER BY lastViewed DESC, updated DESC"#)
            .await;
    assert!(both_terms.contains("HAL-1"));
    let none = keys_for(&client, &server, r#"summary ~ "zzzznomatch*""#).await;
    assert!(none.is_empty());
    let (status, _) = search(&client, &server, &json!({ "jql": r#"summary ~ "\\-draft*""# })).await;
    assert_eq!(status, StatusCode::OK, "escaped reserved characters parse");

    // A known key returns the ticket; an unknown key is Jira's 400, not empty.
    let (status, page) = search(&client, &server, &json!({ "jql": r#"key = "hal-1""# })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page["issues"].as_array().unwrap().len(), 1);
    assert_eq!(page["issues"][0]["key"], "HAL-1");
    let (status, page) = search(&client, &server, &json!({ "jql": r#"key = "XHF-1569""# })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let message = page["errorMessages"][0].as_str().unwrap_or_default();
    assert!(message.contains("XHF-1569"), "error names the unknown key: {message}");

    server.stop().await;
}
