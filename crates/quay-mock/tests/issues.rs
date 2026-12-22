mod common;

use common::*;
use quay_mock::{JIRA_EMAIL, JIRA_TOKEN};
use reqwest::StatusCode;
use serde_json::{Value, json};

const UNAUTHORISED_ISSUE: &str = "Issue does not exist or you do not have permission to see it.";

#[tokio::test]
async fn projects_and_service_desks() {
    let server = standard_server().await;
    let client = client();

    let (status, page) = jira_get(&client, &server, "/rest/api/3/project/search").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page["startAt"], 0);
    assert_eq!(page["maxResults"], 50);
    assert_eq!(page["total"], 5);
    assert_eq!(page["isLast"], true);
    assert!(page["self"].as_str().unwrap().starts_with(&server.base_url()));
    let values = page["values"].as_array().unwrap();
    let keys: Vec<&str> = values.iter().map(|value| value["key"].as_str().unwrap()).collect();
    assert_eq!(keys, ["HAL", "BRT", "OKA", "MFC", "INT"]);
    for value in values {
        assert!(value["id"].is_string());
        assert!(value["name"].is_string());
        assert_eq!(value["simplified"], false);
        assert!(value["avatarUrls"]["48x48"].is_string());
        assert!(matches!(value["projectTypeKey"].as_str(), Some("service_desk" | "software")));
    }
    assert_eq!(values[0]["projectTypeKey"], "service_desk");
    assert_eq!(values[4]["projectTypeKey"], "software");

    let (_, paged) = jira_get(&client, &server, "/rest/api/3/project/search?startAt=2&maxResults=2").await;
    assert_eq!((paged["startAt"].as_u64(), paged["maxResults"].as_u64()), (Some(2), Some(2)));
    assert_eq!(paged["total"], 5);
    assert_eq!(paged["isLast"], false);
    let paged_keys: Vec<&str> =
        paged["values"].as_array().unwrap().iter().map(|v| v["key"].as_str().unwrap()).collect();
    assert_eq!(paged_keys, ["OKA", "MFC"]);
    let (_, last) = jira_get(&client, &server, "/rest/api/3/project/search?startAt=4&maxResults=2").await;
    assert_eq!(last["isLast"], true);
    assert_eq!(last["values"].as_array().unwrap().len(), 1);

    let (status, desks) = jira_get(&client, &server, "/rest/servicedeskapi/servicedesk").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(desks["size"], 4);
    assert_eq!(desks["start"], 0);
    assert_eq!(desks["limit"], 50);
    assert_eq!(desks["isLastPage"], true);
    let desk_values = desks["values"].as_array().unwrap();
    let desk_keys: Vec<&str> =
        desk_values.iter().map(|value| value["projectKey"].as_str().unwrap()).collect();
    assert_eq!(desk_keys, ["HAL", "BRT", "OKA", "MFC"]);
    assert_eq!(desk_values[0]["id"], "1");
    assert_eq!(desk_values[0]["projectId"], "10001");
    assert_eq!(desk_values[0]["projectName"], "Halden Logistics");

    let (_, paged) = jira_get(&client, &server, "/rest/servicedeskapi/servicedesk?start=0&limit=2").await;
    assert_eq!(paged["size"], 2);
    assert_eq!(paged["limit"], 2);
    assert_eq!(paged["isLastPage"], false);
    let (_, paged) = jira_get(&client, &server, "/rest/servicedeskapi/servicedesk?start=2&limit=2").await;
    assert_eq!(paged["isLastPage"], true);
    assert_eq!(paged["values"].as_array().unwrap().len(), 2);

    server.stop().await;
}

#[tokio::test]
async fn issue_json_shape_and_fields_filter() {
    let server = standard_server().await;
    let client = client();
    let base = server.base_url();

    let hal1 = issue(&client, &server, "HAL-1").await;
    assert_eq!(hal1["id"], "10001");
    assert_eq!(hal1["key"], "HAL-1");
    assert_eq!(hal1["self"], format!("{base}/rest/api/3/issue/10001"));
    let fields = &hal1["fields"];
    assert_eq!(fields["summary"], "Pallet scanner sync failing at Leeds depot");
    assert_eq!(fields["status"]["name"], "Waiting for support");
    assert_eq!(fields["status"]["id"], "1");
    assert_eq!(fields["status"]["statusCategory"]["key"], "new");
    assert_eq!(fields["status"]["statusCategory"]["name"], "To Do");
    assert_eq!(fields["status"]["statusCategory"]["id"], "2");
    assert_eq!(fields["priority"]["id"], "2");
    assert_eq!(fields["priority"]["name"], "High");
    assert_eq!(fields["assignee"]["accountId"], "me-0001");
    assert_eq!(fields["assignee"]["displayName"], "Alex Morgan");
    assert_eq!(fields["assignee"]["accountType"], "atlassian");
    assert_eq!(fields["assignee"]["emailAddress"], JIRA_EMAIL);
    assert_eq!(fields["assignee"]["active"], true);
    assert!(fields["assignee"]["avatarUrls"]["48x48"].as_str().unwrap().starts_with(&base));
    assert_eq!(fields["reporter"]["accountId"], "cust-0001");
    assert_eq!(fields["reporter"]["accountType"], "customer");
    assert_eq!(fields["reporter"]["displayName"], "Mark Ellis");
    assert_eq!(fields["reporter"]["emailAddress"], "mark.ellis@halden.example");
    assert_eq!(fields["labels"], json!(["scanner", "sync"]));
    assert_eq!(fields["resolution"], Value::Null);
    let created = fields["created"].as_str().unwrap();
    let updated = fields["updated"].as_str().unwrap();
    assert!(created.ends_with("+0000") && created.len() == 28, "jira timestamp: {created}");
    assert!(updated.ends_with("+0000") && updated.len() == 28);
    assert_eq!(fields["description"]["type"], "doc");
    assert_eq!(fields["description"]["version"], 1);
    assert_eq!(fields["project"]["key"], "HAL");
    assert_eq!(fields["project"]["id"], "10001");
    assert_eq!(fields["project"]["name"], "Halden Logistics");
    assert!(fields["project"]["avatarUrls"]["48x48"].is_string());
    assert_eq!(fields["issuetype"]["name"], "Service Request");
    let request_type = fields["customfield_10101"]["requestType"]["name"].as_str().unwrap();
    assert!(matches!(request_type, "Something's broken" | "Ask a question" | "Request a change"));

    let int1 = issue(&client, &server, "INT-1").await;
    assert!(int1["fields"].get("customfield_10101").is_none());
    assert_eq!(int1["fields"]["issuetype"]["name"], "Task");
    assert_eq!(int1["fields"]["project"]["projectTypeKey"], Value::Null);

    let (status, filtered) =
        jira_get(&client, &server, "/rest/api/3/issue/HAL-1?fields=summary,labels").await;
    assert_eq!(status, StatusCode::OK);
    let mut keys: Vec<&str> = filtered["fields"].as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort();
    assert_eq!(keys, ["labels", "summary"]);
    assert_eq!(filtered["key"], "HAL-1");

    let (status, error) = jira_get(&client, &server, "/rest/api/3/issue/HAL-999").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error["errorMessages"][0], UNAUTHORISED_ISSUE);
    assert_eq!(error["errors"], json!({}));

    let (status, error) = jira_get(&client, &server, "/rest/api/3/does-not-exist").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error["errorMessages"][0], "Not found");

    // Richer ADF in standard fixtures.
    let hal2 = issue(&client, &server, "HAL-2").await;
    assert!(
        hal2["fields"]["description"]["content"]
            .as_array()
            .unwrap()
            .iter()
            .any(|node| node["type"] == "bulletList")
    );
    let brt1 = issue(&client, &server, "BRT-1").await;
    let brt1_nodes = brt1["fields"]["description"]["content"].as_array().unwrap();
    assert!(brt1_nodes.iter().any(|node| node["type"] == "blockquote"));
    let has_link = brt1_nodes.iter().any(|node| {
        node["content"].as_array().is_some_and(|children| {
            children.iter().any(|child| {
                child["marks"].as_array().is_some_and(|marks| marks.iter().any(|mark| mark["type"] == "link"))
            })
        })
    });
    assert!(has_link);
    let oka1 = issue(&client, &server, "OKA-1").await;
    let oka1_nodes = oka1["fields"]["description"]["content"].as_array().unwrap();
    let has_mention = oka1_nodes.iter().any(|node| {
        node["content"]
            .as_array()
            .is_some_and(|children| children.iter().any(|child| child["type"] == "mention"))
    });
    let has_hard_break = oka1_nodes.iter().any(|node| {
        node["content"]
            .as_array()
            .is_some_and(|children| children.iter().any(|child| child["type"] == "hardBreak"))
    });
    assert!(has_mention && has_hard_break);

    server.stop().await;
}

#[tokio::test]
async fn comments_paging_ordering_and_app_author() {
    let server = standard_server().await;
    let client = client();

    let (status, first) =
        jira_get(&client, &server, "/rest/api/3/issue/HAL-10/comment?startAt=0&maxResults=5").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(first["startAt"], 0);
    assert_eq!(first["maxResults"], 5);
    assert_eq!(first["total"], 12);
    let comments = first["comments"].as_array().unwrap();
    assert_eq!(comments.len(), 5);
    let sample = &comments[0];
    assert!(sample["id"].is_string());
    assert!(sample["self"].as_str().unwrap().contains("/rest/api/3/issue/"));
    assert!(sample["author"]["accountId"].is_string());
    assert_eq!(sample["author"], sample["updateAuthor"]);
    assert_eq!(sample["body"]["type"], "doc");
    assert!(sample["created"].as_str().unwrap().ends_with("+0000"));
    assert_eq!(sample["created"], sample["updated"]);
    assert!(sample["jsdPublic"].is_boolean());

    // Collect all 12 across pages, in ascending creation order (default).
    let mut asc_ids = Vec::new();
    let mut asc_created = Vec::new();
    let mut public_flags = Vec::new();
    for start in (0..12).step_by(5) {
        let (_, page) = jira_get(
            &client,
            &server,
            &format!("/rest/api/3/issue/HAL-10/comment?startAt={start}&maxResults=5&orderBy=created"),
        )
        .await;
        let list = page["comments"].as_array().unwrap();
        for comment in list {
            asc_ids.push(comment["id"].as_str().unwrap().to_string());
            asc_created.push(comment["created"].as_str().unwrap().to_string());
            public_flags.push(comment["jsdPublic"].as_bool().unwrap());
        }
    }
    assert_eq!(asc_ids.len(), 12);
    let unique: std::collections::BTreeSet<&String> = asc_ids.iter().collect();
    assert_eq!(unique.len(), 12);
    assert!(asc_created.windows(2).all(|pair| pair[0] <= pair[1]));
    assert!(public_flags.iter().any(|flag| *flag));
    assert!(public_flags.iter().any(|flag| !*flag));

    let (_, desc) =
        jira_get(&client, &server, "/rest/api/3/issue/HAL-10/comment?maxResults=100&orderBy=-created").await;
    let desc_ids: Vec<&str> =
        desc["comments"].as_array().unwrap().iter().map(|comment| comment["id"].as_str().unwrap()).collect();
    let mut expected_desc = asc_ids.clone();
    expected_desc.reverse();
    assert_eq!(desc_ids, expected_desc);

    // The app user is author of an automated comment on HAL-9 and has no email.
    let (_, hal9) = jira_get(&client, &server, "/rest/api/3/issue/HAL-9/comment?maxResults=100").await;
    let app_comment = hal9["comments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|comment| comment["author"]["accountId"] == "app-0001")
        .expect("app-authored comment on HAL-9");
    assert_eq!(app_comment["author"]["accountType"], "app");
    assert_eq!(app_comment["author"]["displayName"], "Automation for Jira");
    assert!(app_comment["author"].get("emailAddress").is_none());
    assert_eq!(app_comment["jsdPublic"], true);

    let (status, error) = jira_get(&client, &server, "/rest/api/3/issue/BRT-999/comment").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error["errorMessages"][0], UNAUTHORISED_ISSUE);

    server.stop().await;
}

#[tokio::test]
async fn servicedesk_comment_posts_into_comments_and_bumps_updated() {
    let server = standard_server().await;
    let state = server.state();
    let client = client();
    let before = state.issue("BRT-1").unwrap();
    let before_updated = before["fields"]["updated"].as_str().unwrap().to_string();
    let before_count = state.comment_count("BRT-1");
    assert_eq!(before_count, 4);

    let now = NOW + 3 * 3_600_000;
    state.set_now(now);
    let response = client
        .post(format!("{}/rest/servicedeskapi/request/BRT-1/comment", server.base_url()))
        .basic_auth(JIRA_EMAIL, Some(JIRA_TOKEN))
        .json(&json!({ "body": "Line one\nLine two", "public": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    let created: Value = response.json().await.unwrap();
    assert!(created["id"].is_string());
    assert_eq!(created["body"], "Line one\nLine two");
    assert_eq!(created["public"], true);
    assert_eq!(created["author"]["accountId"], "me-0001");
    assert_eq!(created["author"]["displayName"], "Alex Morgan");
    assert_eq!(created["author"]["emailAddress"], JIRA_EMAIL);
    assert_eq!(created["author"]["active"], true);
    assert_eq!(created["created"]["iso8601"], "2026-12-17T19:41:07.118+0000");
    assert_eq!(created["created"]["epochMillis"], now);
    assert!(created["created"]["friendly"].is_string());

    assert_eq!(state.comment_count("BRT-1"), before_count + 1);
    let after = state.issue("BRT-1").unwrap();
    assert_eq!(after["fields"]["updated"], "2026-12-17T19:41:07.118+0000");
    assert_ne!(after["fields"]["updated"], before_updated);

    // The comment appears in the Jira comments endpoint with an ADF body and jsdPublic.
    let (_, comments) = jira_get(
        &client,
        &server,
        &format!("/rest/api/3/issue/BRT-1/comment?startAt={before_count}&maxResults=10"),
    )
    .await;
    assert_eq!(comments["total"], before_count + 1);
    let comment = &comments["comments"][0];
    assert_eq!(comment["id"], created["id"]);
    assert_eq!(comment["jsdPublic"], true);
    assert_eq!(comment["author"]["accountId"], "me-0001");
    let adf = comment["body"]["content"].as_array().unwrap();
    assert_eq!(adf.len(), 2);
    assert_eq!(adf[0]["type"], "paragraph");
    assert_eq!(adf[0]["content"][0]["text"], "Line one");
    assert_eq!(adf[1]["content"][0]["text"], "Line two");

    // An internal note sets jsdPublic false.
    let (status, internal) = jira_post(
        &client,
        &server,
        "/rest/servicedeskapi/request/BRT-1/comment",
        &json!({ "body": "Internal note only", "public": false }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(internal["public"], false);
    assert_eq!(state.comment_count("BRT-1"), before_count + 2);
    let (_, comments) = jira_get(
        &client,
        &server,
        &format!("/rest/api/3/issue/BRT-1/comment?startAt={}&maxResults=10", before_count + 1),
    )
    .await;
    assert_eq!(comments["comments"][0]["jsdPublic"], false);
    assert_eq!(comments["comments"][0]["body"]["content"][0]["content"][0]["text"], "Internal note only");

    // A later `updated >=` search finds the bumped issue.
    let recent = search_keys(&client, &server, "updated >= -1h").await;
    assert!(recent.contains(&"BRT-1".to_string()));
    assert!(!recent.contains(&"HAL-1".to_string()));
    let by_timestamp = search_keys(&client, &server, "updated >= \"2026-12-17 19:00\"").await;
    assert!(by_timestamp.contains(&"BRT-1".to_string()));

    // Unknown keys and software projects are rejected.
    let (status, error) = jira_post(
        &client,
        &server,
        "/rest/servicedeskapi/request/BRT-999/comment",
        &json!({ "body": "x", "public": true }),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error["errorMessages"][0], UNAUTHORISED_ISSUE);
    let (status, _) = jira_post(
        &client,
        &server,
        "/rest/servicedeskapi/request/INT-1/comment",
        &json!({ "body": "x", "public": true }),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // HAL-12 is a service-desk issue without a request type; the request
    // comment endpoint returns 404 for it (JSDCLOUD-15609).
    let (_, old_issue) = jira_get(&client, &server, "/rest/api/3/issue/HAL-12").await;
    assert!(old_issue["fields"][quay_mock::REQUEST_TYPE_FIELD].is_null());
    let (status, error) = jira_post(
        &client,
        &server,
        "/rest/servicedeskapi/request/HAL-12/comment",
        &json!({ "body": "x", "public": true }),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        error["errorMessages"][0],
        "Either you don't have access to this request type, or it doesn't exist."
    );

    server.stop().await;
}

#[tokio::test]
async fn transitions_change_status_and_record_changelog() {
    let server = standard_server().await;
    let state = server.state();
    let client = client();
    let now = NOW + 60_000;
    state.set_now(now);
    let before = issue(&client, &server, "HAL-1").await;
    let before_changelog =
        jira_get(&client, &server, "/rest/api/3/issue/HAL-1/changelog?maxResults=100").await.1;
    let before_total = before_changelog["total"].as_u64().unwrap();

    let (status, body) = jira_get(&client, &server, "/rest/api/3/issue/HAL-1/transitions").await;
    assert_eq!(status, StatusCode::OK);
    let transitions = body["transitions"].as_array().unwrap();
    assert_eq!(transitions.len(), 7);
    assert!(transitions.iter().any(|t| t["to"]["name"] == "Pending QA"));
    let mut target_id = None;
    for transition in transitions {
        assert_eq!(transition["hasScreen"], false);
        assert_eq!(transition["name"], transition["to"]["name"]);
        assert!(transition["to"]["statusCategory"]["key"].is_string());
        assert!(transition["to"]["statusCategory"]["name"].is_string());
        assert!(transition["to"]["statusCategory"]["id"].is_string());
        assert_ne!(transition["to"]["name"], "Waiting for support");
        if transition["to"]["name"] == "In progress" {
            target_id = transition["id"].as_str().map(ToString::to_string);
        }
    }
    let target_id = target_id.expect("transition to In progress");

    let response = jira(
        &client,
        &server,
        reqwest::Method::POST,
        "/rest/api/3/issue/HAL-1/transitions",
        Some(&json!({ "transition": { "id": target_id } })),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert!(response.text().await.unwrap().is_empty());

    let after = issue(&client, &server, "HAL-1").await;
    assert_eq!(after["fields"]["status"]["name"], "In progress");
    assert_eq!(after["fields"]["status"]["statusCategory"]["key"], "indeterminate");
    assert_eq!(after["fields"]["updated"], "2026-12-17T16:42:07.118+0000");
    assert_ne!(before["fields"]["updated"], after["fields"]["updated"]);

    let (_, changelog) = jira_get(&client, &server, "/rest/api/3/issue/HAL-1/changelog").await;
    assert_eq!(changelog["total"], before_total + 1);
    assert_eq!(changelog["isLast"], true);
    assert!(changelog["self"].as_str().unwrap().ends_with("/changelog"));
    let last = changelog["values"].as_array().unwrap().last().unwrap();
    assert_eq!(last["author"]["accountId"], "me-0001");
    assert_eq!(last["created"], "2026-12-17T16:42:07.118+0000");
    let item = &last["items"][0];
    assert_eq!(item["field"], "status");
    assert_eq!(item["fieldtype"], "jira");
    assert_eq!(item["from"], "1");
    assert_eq!(item["fromString"], "Waiting for support");
    assert_eq!(item["toString"], "In progress");
    assert_eq!(item["to"], target_id);

    // Changelog paging on an issue with several fixture entries.
    let (_, full) = jira_get(&client, &server, "/rest/api/3/issue/BRT-2/changelog?maxResults=100").await;
    let total = full["total"].as_u64().unwrap();
    assert!(total >= 3);
    let (_, page) =
        jira_get(&client, &server, "/rest/api/3/issue/BRT-2/changelog?startAt=1&maxResults=1").await;
    assert_eq!(page["startAt"], 1);
    assert_eq!(page["maxResults"], 1);
    assert_eq!(page["total"], total);
    assert_eq!(page["values"].as_array().unwrap().len(), 1);
    assert_eq!(page["isLast"], false);
    let (_, tail) =
        jira_get(&client, &server, &format!("/rest/api/3/issue/BRT-2/changelog?startAt={total}")).await;
    assert_eq!(tail["isLast"], true);
    assert!(tail["values"].as_array().unwrap().is_empty());

    // The current status is no longer offered as a transition.
    let (_, body) = jira_get(&client, &server, "/rest/api/3/issue/HAL-1/transitions").await;
    let names: Vec<&str> = body["transitions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|transition| transition["to"]["name"].as_str().unwrap())
        .collect();
    assert!(!names.contains(&"In progress"));
    assert!(names.contains(&"Waiting for support"));

    // Unknown or current transition ids are 400.
    let (status, _) = jira_post(
        &client,
        &server,
        "/rest/api/3/issue/HAL-1/transitions",
        &json!({ "transition": { "id": "999" } }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = jira_post(
        &client,
        &server,
        "/rest/api/3/issue/HAL-1/transitions",
        &json!({ "transition": { "id": target_id } }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = jira_post(
        &client,
        &server,
        "/rest/api/3/issue/HAL-999/transitions",
        &json!({ "transition": { "id": "1" } }),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = jira_get(&client, &server, "/rest/api/3/issue/HAL-999/transitions").await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    server.stop().await;
}

#[tokio::test]
async fn assignee_update_records_changelog() {
    let server = standard_server().await;
    let state = server.state();
    let client = client();
    state.set_now(NOW + 120_000);
    let before =
        jira_get(&client, &server, "/rest/api/3/issue/HAL-1/changelog").await.1["total"].as_u64().unwrap();

    let (status, _) =
        jira_put(&client, &server, "/rest/api/3/issue/HAL-1/assignee", &json!({ "accountId": "priya-0002" }))
            .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let after = issue(&client, &server, "HAL-1").await;
    assert_eq!(after["fields"]["assignee"]["accountId"], "priya-0002");
    assert_eq!(after["fields"]["assignee"]["displayName"], "Priya Nair");
    assert_eq!(after["fields"]["updated"], "2026-12-17T16:43:07.118+0000");

    let (_, changelog) = jira_get(&client, &server, "/rest/api/3/issue/HAL-1/changelog").await;
    assert_eq!(changelog["total"], before + 1);
    let last = changelog["values"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(last["author"]["accountId"], "me-0001");
    let item = &last["items"][0];
    assert_eq!(item["field"], "assignee");
    assert_eq!(item["from"], "me-0001");
    assert_eq!(item["fromString"], "Alex Morgan");
    assert_eq!(item["to"], "priya-0002");
    assert_eq!(item["toString"], "Priya Nair");

    let (status, _) =
        jira_put(&client, &server, "/rest/api/3/issue/HAL-1/assignee", &json!({ "accountId": null })).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let unassigned = issue(&client, &server, "HAL-1").await;
    assert_eq!(unassigned["fields"]["assignee"], Value::Null);
    let (_, changelog) = jira_get(&client, &server, "/rest/api/3/issue/HAL-1/changelog").await;
    assert_eq!(changelog["total"], before + 2);
    let last = changelog["values"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(last["items"][0]["from"], "priya-0002");
    assert_eq!(last["items"][0]["to"], Value::Null);
    assert_eq!(last["items"][0]["toString"], Value::Null);

    let (status, _) =
        jira_put(&client, &server, "/rest/api/3/issue/HAL-1/assignee", &json!({ "accountId": "ghost-9999" }))
            .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) =
        jira_put(&client, &server, "/rest/api/3/issue/HAL-999/assignee", &json!({ "accountId": null })).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    server.stop().await;
}

#[tokio::test]
async fn put_issue_updates_fields_and_update_operations() {
    let server = standard_server().await;
    let state = server.state();
    let client = client();
    state.set_now(NOW + 180_000);
    let before =
        jira_get(&client, &server, "/rest/api/3/issue/BRT-3/changelog").await.1["total"].as_u64().unwrap();
    let original_summary =
        issue(&client, &server, "BRT-3").await["fields"]["summary"].as_str().unwrap().to_string();

    let (status, _) = jira_put(
        &client,
        &server,
        "/rest/api/3/issue/BRT-3",
        &json!({
            "fields": {
                "priority": { "name": "Highest" },
                "summary": "Add dairy-free range to the spring catalogue"
            }
        }),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let after = issue(&client, &server, "BRT-3").await;
    assert_eq!(after["fields"]["priority"]["name"], "Highest");
    assert_eq!(after["fields"]["priority"]["id"], "1");
    assert_eq!(after["fields"]["summary"], "Add dairy-free range to the spring catalogue");
    assert_eq!(after["fields"]["updated"], "2026-12-17T16:44:07.118+0000");

    let (_, changelog) = jira_get(&client, &server, "/rest/api/3/issue/BRT-3/changelog").await;
    assert_eq!(changelog["total"], before + 2);
    let entries = changelog["values"].as_array().unwrap();
    let priority_entry = entries.iter().rev().find(|entry| entry["items"][0]["field"] == "priority").unwrap();
    assert_eq!(priority_entry["author"]["accountId"], "me-0001");
    assert_eq!(priority_entry["items"][0]["fromString"], "Medium");
    assert_eq!(priority_entry["items"][0]["toString"], "Highest");
    let summary_entry = entries.iter().rev().find(|entry| entry["items"][0]["field"] == "summary").unwrap();
    assert_eq!(summary_entry["items"][0]["fromString"], original_summary);
    assert_eq!(summary_entry["items"][0]["toString"], "Add dairy-free range to the spring catalogue");

    // Replace labels through fields.
    let (status, _) = jira_put(
        &client,
        &server,
        "/rest/api/3/issue/BRT-3",
        &json!({ "fields": { "labels": ["wholesale", "dairy-free"] } }),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        issue(&client, &server, "BRT-3").await["fields"]["labels"],
        json!(["wholesale", "dairy-free"])
    );

    // Add and remove labels through update operations.
    let before_ops =
        jira_get(&client, &server, "/rest/api/3/issue/BRT-3/changelog").await.1["total"].as_u64().unwrap();
    let (status, _) = jira_put(
        &client,
        &server,
        "/rest/api/3/issue/BRT-3",
        &json!({ "update": { "labels": [{ "add": "launch" }, { "remove": "wholesale" }] } }),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let labels = &issue(&client, &server, "BRT-3").await["fields"]["labels"];
    assert_eq!(labels, &json!(["dairy-free", "launch"]));
    let (_, changelog) = jira_get(&client, &server, "/rest/api/3/issue/BRT-3/changelog").await;
    assert_eq!(changelog["total"], before_ops + 1);
    let last = changelog["values"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(last["items"][0]["field"], "labels");
    assert_eq!(last["items"][0]["fromString"], "wholesale dairy-free");
    assert_eq!(last["items"][0]["toString"], "dairy-free launch");

    // Priority can be given by id.
    let (status, _) = jira_put(
        &client,
        &server,
        "/rest/api/3/issue/BRT-3",
        &json!({ "fields": { "priority": { "id": "4" } } }),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(issue(&client, &server, "BRT-3").await["fields"]["priority"]["name"], "Low");

    // Unknown priority is a 400 and changes nothing.
    let (status, _) = jira_put(
        &client,
        &server,
        "/rest/api/3/issue/BRT-3",
        &json!({ "fields": { "priority": { "name": "Emergency" } } }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(issue(&client, &server, "BRT-3").await["fields"]["priority"]["name"], "Low");

    let (status, _) =
        jira_put(&client, &server, "/rest/api/3/issue/BRT-999", &json!({ "fields": { "summary": "x" } }))
            .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    server.stop().await;
}

#[tokio::test]
async fn picker_approvers_site_serves_the_multiuserpicker_fields_and_reads_writes() {
    let server = picker_server().await;
    let client = client();

    // The field list has the four relevant entries from a site without an
    // sd-approvers field, and no sd-approvers schema anywhere.
    let (status, fields) = jira_get(&client, &server, "/rest/api/3/field").await;
    assert_eq!(status, StatusCode::OK);
    let list = fields.as_array().unwrap();
    assert!(
        list.iter().all(|field| field["schema"]["custom"] != "com.atlassian.servicedesk:sd-approvers"),
        "{fields}"
    );
    let by_id = |id: &str| list.iter().find(|field| field["id"] == id).unwrap().clone();
    assert_eq!(
        by_id("customfield_11300"),
        json!({"id":"customfield_11300","key":"customfield_11300","name":"Approvers","untranslatedName":"Approvers","custom":true,"orderable":true,"navigable":true,"searchable":true,"clauseNames":["Approvers[User Picker (multiple users)]","cf[11300]","Approvers"],"schema":{"type":"array","items":"user","custom":"com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker","customId":11300}})
    );
    assert_eq!(
        by_id("customfield_10900"),
        json!({"id":"customfield_10900","key":"customfield_10900","name":"Approvals","untranslatedName":"Approvals","custom":true,"orderable":true,"navigable":true,"searchable":true,"clauseNames":["cf[10900]","Approvals","Approvals[Approvals]"],"schema":{"type":"sd-approvals","custom":"com.atlassian.servicedesk.approvals-plugin:sd-approvals","customId":10900}})
    );
    assert_eq!(
        by_id("customfield_11808"),
        json!({"id":"customfield_11808","key":"customfield_11808","name":"Approver groups","untranslatedName":"Approver groups","custom":true,"orderable":true,"navigable":true,"searchable":true,"clauseNames":["Approver groups[Group Picker (multiple groups)]","Approver groups","cf[11808]"],"schema":{"type":"array","items":"group","custom":"com.atlassian.jira.plugin.system.customfieldtypes:multigrouppicker","customId":11808}})
    );
    assert_eq!(
        by_id("customfield_10500"),
        json!({"id":"customfield_10500","key":"customfield_10500","name":"Request participants","untranslatedName":"Request participants","custom":true,"orderable":true,"navigable":true,"searchable":true,"clauseNames":["Request participants","cf[10500]"],"schema":{"type":"array","items":"user","custom":"com.atlassian.servicedesk:sd-request-participants","customId":10500}})
    );
    assert!(list.iter().all(|field| field["id"] != "customfield_10050"));
    assert!(list.iter().all(|field| field["id"] != "customfield_10061"));

    // HAL-7 is Pending QA with one approver in customfield_11300 and a
    // changelog entry adding them; the Approvals field stays untouched.
    let (status, hal7) = jira_get(&client, &server, "/rest/api/3/issue/HAL-7?expand=changelog").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(hal7["fields"]["status"]["name"], "Pending QA");
    assert_eq!(hal7["fields"]["customfield_11300"].as_array().unwrap().len(), 1);
    assert_eq!(hal7["fields"]["customfield_11300"][0]["displayName"], "Priya Nair");
    assert!(hal7["fields"].get("customfield_10050").is_none());
    assert!(
        hal7["changelog"]["histories"].as_array().unwrap().iter().any(|entry| {
            entry["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["field"] == "Approvers" && item["toString"] == "Priya Nair")
        }),
        "{}",
        hal7["changelog"]
    );

    // Editmeta exposes the picker on HAL and BRT with add/set/remove, and
    // omits Approvals and Approver groups.
    for key in ["HAL-7", "BRT-1"] {
        let (status, meta) = jira_get(&client, &server, &format!("/rest/api/3/issue/{key}/editmeta")).await;
        assert_eq!(status, StatusCode::OK);
        let fields = meta["fields"].as_object().unwrap();
        let approvers = &fields["customfield_11300"];
        assert_eq!(approvers["name"], "Approvers");
        assert_eq!(
            approvers["schema"]["custom"],
            "com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker"
        );
        assert_eq!(approvers["operations"], json!(["set", "add", "remove"]));
        assert!(!fields.contains_key("customfield_10050"));
        assert!(!fields.contains_key("customfield_10900"));
        assert!(!fields.contains_key("customfield_11808"));
        assert!(fields.contains_key("customfield_10500"));
    }

    // Add and remove use the documented update operations with accountId and
    // keep the Approvals field alone. Unknown users and off-screen fields are
    // refused with Jira's field error shape.
    let (status, _) = jira_put(
        &client,
        &server,
        "/rest/api/3/issue/HAL-7",
        &json!({ "update": { "customfield_11300": [
            { "add": { "accountId": "john-0003" } }
        ] } }),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, hal7) = jira_get(&client, &server, "/rest/api/3/issue/HAL-7").await;
    assert_eq!(hal7["fields"]["customfield_11300"].as_array().unwrap().len(), 2);
    let (status, _) = jira_put(
        &client,
        &server,
        "/rest/api/3/issue/HAL-7",
        &json!({ "update": { "customfield_11300": [
            { "remove": { "accountId": "priya-0002" } }
        ] } }),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, hal7) = jira_get(&client, &server, "/rest/api/3/issue/HAL-7").await;
    let approvers = hal7["fields"]["customfield_11300"].as_array().unwrap();
    assert_eq!(approvers.len(), 1);
    assert_eq!(approvers[0]["accountId"], "john-0003");

    let (status, error) = jira_put(
        &client,
        &server,
        "/rest/api/3/issue/HAL-7",
        &json!({ "update": { "customfield_11300": [
            { "add": { "accountId": "ghost" } }
        ] } }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(
        error["errorMessages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|message| message.as_str().is_some_and(|text| text.contains("ghost"))),
        "{error}"
    );
    let (_, hal7) = jira_get(&client, &server, "/rest/api/3/issue/HAL-7").await;
    let approvers = hal7["fields"]["customfield_11300"].as_array().unwrap();
    assert_eq!(approvers.len(), 1);
    assert_eq!(approvers[0]["accountId"], "john-0003");
    let (status, error) = jira_put(
        &client,
        &server,
        "/rest/api/3/issue/HAL-7",
        &json!({ "fields": { "customfield_10900": [] } }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error["errors"]["customfield_10900"].is_string(), "{error}");

    server.stop().await;
}

#[tokio::test]
async fn editmeta_approvers_differ_by_space() {
    let server = standard_server().await;
    let client = client();

    for key in ["HAL-1", "BRT-1"] {
        let (status, meta) = jira_get(&client, &server, &format!("/rest/api/3/issue/{key}/editmeta")).await;
        assert_eq!(status, StatusCode::OK);
        let fields = meta["fields"].as_object().unwrap();
        assert_eq!(fields["summary"]["name"], "Summary");
        assert_eq!(fields["labels"]["name"], "Labels");
        assert_eq!(fields["priority"]["name"], "Priority");
        let allowed: Vec<&str> = fields["priority"]["allowedValues"]
            .as_array()
            .unwrap()
            .iter()
            .map(|priority| priority["name"].as_str().unwrap())
            .collect();
        assert_eq!(allowed, ["Highest", "High", "Medium", "Low"]);
        let approvers = &fields["customfield_10050"];
        assert_eq!(approvers["name"], "Approvers");
        assert_eq!(approvers["key"], "customfield_10050");
        assert_eq!(approvers["schema"]["type"], "array");
        assert_eq!(approvers["schema"]["items"], "user");
        assert_eq!(approvers["schema"]["custom"], "com.atlassian.servicedesk:sd-approvers");
        assert_eq!(approvers["schema"]["customId"], 10050);
        assert_eq!(approvers["operations"], json!(["set", "add", "remove"]));
        let participants = &fields["customfield_10061"];
        assert_eq!(participants["name"], "Request participants");
        assert_eq!(participants["key"], "customfield_10061");
        assert_eq!(participants["schema"]["type"], "array");
        assert_eq!(participants["schema"]["items"], "user");
        assert_eq!(participants["schema"]["custom"], "com.atlassian.servicedesk:sd-request-participants");
        assert_eq!(participants["schema"]["customId"], 10061);
        let expected_ops =
            if key.starts_with("HAL") { json!(["set", "add", "remove"]) } else { json!(["set"]) };
        assert_eq!(participants["operations"], expected_ops, "{key}");
    }

    for key in ["OKA-1", "MFC-1", "INT-1"] {
        let (status, meta) = jira_get(&client, &server, &format!("/rest/api/3/issue/{key}/editmeta")).await;
        assert_eq!(status, StatusCode::OK);
        let fields = meta["fields"].as_object().unwrap();
        assert!(fields.contains_key("summary"));
        assert!(fields.contains_key("priority"));
        assert!(fields.contains_key("labels"));
        assert!(!fields.contains_key("customfield_10050"), "{key} must not expose Approvers");
        assert!(!fields.contains_key("customfield_10061"), "{key} must not expose Request participants");
    }

    let (status, _) = jira_get(&client, &server, "/rest/api/3/issue/HAL-999/editmeta").await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    server.stop().await;
}

#[tokio::test]
async fn assignable_search_returns_matching_agents() {
    let server = standard_server().await;
    let client = client();

    let (status, users) =
        jira_get(&client, &server, "/rest/api/3/user/assignable/search?issueKey=HAL-1&query=pri").await;
    assert_eq!(status, StatusCode::OK);
    let list = users.as_array().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["accountId"], "priya-0002");
    assert_eq!(list[0]["displayName"], "Priya Nair");
    assert_eq!(list[0]["accountType"], "atlassian");

    let (_, users) =
        jira_get(&client, &server, "/rest/api/3/user/assignable/search?issueKey=HAL-1&query=ALEX").await;
    let list = users.as_array().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["accountId"], "me-0001");

    let (_, all) =
        jira_get(&client, &server, "/rest/api/3/user/assignable/search?issueKey=HAL-1&query=").await;
    let list = all.as_array().unwrap();
    assert_eq!(list.len(), 5);
    assert!(list.iter().all(|user| user["accountType"] == "atlassian"));

    let (_, customers) =
        jira_get(&client, &server, "/rest/api/3/user/assignable/search?issueKey=HAL-1&query=Mark").await;
    assert!(customers.as_array().unwrap().is_empty());

    server.stop().await;
}

#[tokio::test]
async fn put_issue_rejects_fields_and_operations_missing_from_editmeta() {
    let server = standard_server().await;
    let client = client();

    let hal_fields = jira_get(&client, &server, "/rest/api/3/issue/HAL-1/editmeta").await.1["fields"]
        .as_object()
        .unwrap()
        .clone();
    for field in ["reporter", "components", "fixVersions", "duedate", "priority", "summary", "labels"] {
        assert!(hal_fields.contains_key(field), "HAL-1 editmeta should include {field}");
    }
    assert!(!hal_fields.contains_key("resolution"));
    // Reporter is editable on the software Space INT's normal issues.
    let int1 = jira_get(&client, &server, "/rest/api/3/issue/INT-1/editmeta").await.1;
    assert!(int1["fields"].as_object().unwrap().contains_key("reporter"));
    let int6 = jira_get(&client, &server, "/rest/api/3/issue/INT-6/editmeta").await.1["fields"]
        .as_object()
        .unwrap()
        .clone();
    assert!(!int6.contains_key("reporter"));
    assert!(!int6.contains_key("duedate"));

    let screen_error = |field: &str| {
        format!("Field '{field}' cannot be set. It is not on the appropriate screen, or unknown.")
    };
    let check_reject = |result: (StatusCode, Value), field: &str| {
        let (status, error) = result;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{field}: {error}");
        assert_eq!(error["errorMessages"], json!([]));
        assert_eq!(error["errors"][field], json!(screen_error(field)));
    };

    // Resolution is transition-only except on INT-1.
    for key in ["HAL-1", "INT-2"] {
        let (status, error) = jira_put(
            &client,
            &server,
            &format!("/rest/api/3/issue/{key}"),
            &json!({ "fields": { "resolution": { "id": "1" } } }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{key}");
        assert_eq!(error["errorMessages"], json!([]));
        assert_eq!(error["errors"]["resolution"], json!(screen_error("resolution")));
        assert_eq!(issue(&client, &server, key).await["fields"]["resolution"], Value::Null);
    }
    let (status, _) = jira_put(
        &client,
        &server,
        "/rest/api/3/issue/INT-1",
        &json!({ "fields": { "resolution": { "id": "2" } } }),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // reporter: null is rejected, and fields omitted from editmeta are rejected.
    check_reject(
        jira_put(&client, &server, "/rest/api/3/issue/HAL-1", &json!({ "fields": { "reporter": null } }))
            .await,
        "reporter",
    );
    for body in [
        json!({ "fields": { "reporter": { "accountId": "priya-0002" } } }),
        json!({ "fields": { "duedate": "2027-02-01" } }),
        json!({ "fields": { "unknownField": 1 } }),
    ] {
        let (status, error) = jira_put(&client, &server, "/rest/api/3/issue/INT-6", &body).await;
        let field = body["fields"].as_object().unwrap().keys().next().unwrap();
        assert_eq!(status, StatusCode::BAD_REQUEST, "{field}");
        assert_eq!(error["errorMessages"], json!([]));
        assert_eq!(error["errors"][field.as_str()], json!(screen_error(field)));
    }
    check_reject(
        jira_put(&client, &server, "/rest/api/3/issue/HAL-1", &json!({ "fields": { "bogus": 1 } })).await,
        "bogus",
    );
    // An update operation absent from editmeta's operations is rejected too.
    for (field, body) in [
        ("priority", json!({ "update": { "priority": [{ "add": "x" }] } })),
        ("labels", json!({ "update": { "labels": [{ "move": "x" }] } })),
    ] {
        let (status, error) = jira_put(&client, &server, "/rest/api/3/issue/HAL-1", &body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{field}");
        assert_eq!(error["errorMessages"], json!([]));
        assert_eq!(error["errors"][field], json!(screen_error(field)));
    }

    // Reporter is editable on the software fixture INT-1.
    let (status, _) = jira_put(
        &client,
        &server,
        "/rest/api/3/issue/INT-1",
        &json!({ "fields": { "reporter": { "accountId": "priya-0002" } } }),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(issue(&client, &server, "INT-1").await["fields"]["reporter"]["accountId"], "priya-0002");
    // A valid component update still succeeds.
    let (status, _) = jira_put(
        &client,
        &server,
        "/rest/api/3/issue/HAL-1",
        &json!({ "fields": { "components": [{ "id": "10101" }, { "id": "10102" }] } }),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let components =
        issue(&client, &server, "HAL-1").await["fields"]["components"].as_array().unwrap().clone();
    assert_eq!(components.len(), 2);

    server.stop().await;

    // The worst-case BIG Space has no components or fix versions on its screen.
    let worst = worst_server().await;
    let big_fields = jira_get(&client, &worst, "/rest/api/3/issue/BIG-1/editmeta").await.1["fields"]
        .as_object()
        .unwrap()
        .clone();
    assert!(!big_fields.contains_key("components"));
    assert!(!big_fields.contains_key("fixVersions"));
    for (field, value) in [("components", json!([])), ("fixVersions", json!([]))] {
        let (status, error) =
            jira_put(&client, &worst, "/rest/api/3/issue/BIG-1", &json!({ "fields": { field: value } }))
                .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{field}");
        assert_eq!(error["errorMessages"], json!([]));
        assert_eq!(error["errors"][field], json!(screen_error(field)));
    }
    worst.stop().await;
}

#[tokio::test]
async fn request_participants_404_without_request_type_and_user_search_returns_active_users() {
    let server = standard_server().await;
    let client = client();

    let (status, _) = jira_get(&client, &server, "/rest/servicedeskapi/request/HAL-12/participant").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, body) = jira_get(&client, &server, "/rest/servicedeskapi/request/HAL-1/participant").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["values"].as_array().unwrap().len(), 2);

    // The issue's Request participants field carries user objects with
    // accountId and displayName for every Service Management ticket, including
    // older ones without a request type.
    let (_, hal1) = jira_get(&client, &server, "/rest/api/3/issue/HAL-1").await;
    let participants = hal1["fields"]["customfield_10061"].as_array().unwrap();
    assert_eq!(participants.len(), 2);
    assert_eq!(participants[0]["accountId"], "cust-0001");
    assert_eq!(participants[0]["displayName"], "Mark Ellis");
    assert_eq!(participants[1]["accountId"], "john-0003");
    assert_eq!(participants[1]["displayName"], "John Ahern");
    let (_, hal12) = jira_get(&client, &server, "/rest/api/3/issue/HAL-12").await;
    assert_eq!(hal12["fields"]["customfield_10101"], Value::Null);
    assert_eq!(hal12["fields"]["customfield_10061"].as_array().unwrap().len(), 1);
    let (_, hal7) = jira_get(&client, &server, "/rest/api/3/issue/HAL-7").await;
    assert_eq!(hal7["fields"]["status"]["name"], "Pending QA");
    let approvers = hal7["fields"]["customfield_10050"].as_array().unwrap();
    assert_eq!(approvers.len(), 2);
    assert_eq!(approvers[0]["displayName"], "Priya Nair");
    assert_eq!(approvers[1]["displayName"], "John Ahern");
    let (_, all_fields) = jira_get(&client, &server, "/rest/api/3/field").await;
    assert!(
        all_fields.as_array().unwrap().iter().any(|field| {
            field["schema"]["custom"] == "com.atlassian.servicedesk:sd-request-participants"
        })
    );

    // Find users returns only active users matching the query.
    let (_, former) = jira_get(&client, &server, "/rest/api/3/user/search?query=Former").await;
    assert!(former.as_array().unwrap().is_empty());
    let (_, mark) = jira_get(&client, &server, "/rest/api/3/user/search?query=mark").await;
    let mark = mark.as_array().unwrap();
    assert_eq!(mark.len(), 1);
    assert_eq!(mark[0]["accountId"], "cust-0001");
    assert_eq!(mark[0]["displayName"], "Mark Ellis");

    server.stop().await;
}
