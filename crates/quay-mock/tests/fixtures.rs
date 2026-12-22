mod common;

use std::collections::BTreeSet;

use common::*;
use quay_mock::MockServer;
use reqwest::StatusCode;
use serde_json::{Value, json};

fn canonical(value: &Value, server: &MockServer) -> String {
    value.to_string().replace(&server.tempo_base_url(), "TEMPO_BASE").replace(&server.base_url(), "JIRA_BASE")
}

fn walk_adf(node: &Value, found: &mut BTreeSet<String>) {
    if let Some(kind) = node.get("type").and_then(Value::as_str) {
        match kind {
            "codeBlock" | "blockquote" | "bulletList" | "mention" | "hardBreak" => {
                found.insert(kind.to_string());
            }
            "text"
                if node["marks"]
                    .as_array()
                    .is_some_and(|marks| marks.iter().any(|mark| mark["type"] == "link")) =>
            {
                found.insert("link".to_string());
            }
            _ => {}
        }
    }
    if let Some(children) = node.get("content").and_then(Value::as_array) {
        for child in children {
            walk_adf(child, found);
        }
    }
}

#[tokio::test]
async fn standard_fixtures_are_deterministic() {
    let server_a = standard_server().await;
    let server_b = standard_server().await;
    let client = client();

    let body = json!({ "jql": "", "maxResults": 100, "expand": "changelog" });
    let issues_a = search_all(&client, &server_a, &body).await;
    let issues_b = search_all(&client, &server_b, &body).await;
    assert_eq!(issues_a.len(), 46);
    assert_eq!(issues_b.len(), 46);
    let json_a: Vec<String> = issues_a.iter().map(|value| canonical(value, &server_a)).collect();
    let json_b: Vec<String> = issues_b.iter().map(|value| canonical(value, &server_b)).collect();
    assert_eq!(json_a, json_b);

    for key in ["HAL-1", "HAL-10", "BRT-1", "OKA-1", "MFC-5", "INT-1"] {
        let (_, ca) =
            jira_get(&client, &server_a, &format!("/rest/api/3/issue/{key}/comment?maxResults=100")).await;
        let (_, cb) =
            jira_get(&client, &server_b, &format!("/rest/api/3/issue/{key}/comment?maxResults=100")).await;
        assert_eq!(canonical(&ca, &server_a), canonical(&cb, &server_b), "comments differ for {key}");
        let (_, la) =
            jira_get(&client, &server_a, &format!("/rest/api/3/issue/{key}/changelog?maxResults=100")).await;
        let (_, lb) =
            jira_get(&client, &server_b, &format!("/rest/api/3/issue/{key}/changelog?maxResults=100")).await;
        assert_eq!(canonical(&la, &server_a), canonical(&lb, &server_b), "changelog differs for {key}");
    }

    let (_, pa) = jira_get(&client, &server_a, "/rest/api/3/project/search").await;
    let (_, pb) = jira_get(&client, &server_b, "/rest/api/3/project/search").await;
    assert_eq!(canonical(&pa, &server_a), canonical(&pb, &server_b));

    let (_, da) = jira_get(&client, &server_a, "/rest/servicedeskapi/servicedesk").await;
    let (_, db) = jira_get(&client, &server_b, "/rest/servicedeskapi/servicedesk").await;
    assert_eq!(canonical(&da, &server_a), canonical(&db, &server_b));

    let worklogs_a: Vec<String> =
        server_a.state().worklogs().iter().map(|v| canonical(v, &server_a)).collect();
    let worklogs_b: Vec<String> =
        server_b.state().worklogs().iter().map(|v| canonical(v, &server_b)).collect();
    assert_eq!(worklogs_a, worklogs_b);
    assert_eq!(worklogs_a.len(), 15);

    server_a.stop().await;
    server_b.stop().await;
}

#[tokio::test]
async fn standard_fixtures_have_realistic_mix() {
    let server = standard_server().await;
    let state = server.state();
    let client = client();

    let keys = search_keys(&client, &server, "").await;
    assert_eq!(keys.len(), 46);
    for (prefix, expected) in [("HAL", 12), ("BRT", 10), ("OKA", 8), ("MFC", 5), ("INT", 11)] {
        let count = keys.iter().filter(|key| key.starts_with(&format!("{prefix}-"))).count();
        assert_eq!(count, expected, "{prefix} issue count");
    }

    let mut counts = Vec::new();
    for key in &keys {
        counts.push(state.comment_count(key));
    }
    assert_eq!(counts.iter().min(), Some(&0));
    assert_eq!(counts.iter().max(), Some(&12));
    assert!(counts.iter().filter(|count| **count == 0).count() >= 2);
    assert!(counts.iter().filter(|count| **count >= 10).count() >= 1);
    assert!(counts.iter().all(|count| *count <= 12));

    let issues = search_all(&client, &server, &json!({ "jql": "", "maxResults": 100 })).await;
    let mut statuses = BTreeSet::new();
    let mut priorities = BTreeSet::new();
    let mut assignees = BTreeSet::new();
    for issue in &issues {
        let fields = &issue["fields"];
        statuses.insert(fields["status"]["name"].as_str().unwrap().to_string());
        match fields["priority"]["name"].as_str() {
            Some(name) => {
                priorities.insert(name.to_string());
            }
            None => {
                assert_eq!(fields["priority"], Value::Null);
            }
        }
        match fields["assignee"]["accountId"].as_str() {
            Some(id) => {
                assignees.insert(id.to_string());
            }
            None => {
                assert_eq!(fields["assignee"], Value::Null);
            }
        }
        let resolved = matches!(fields["status"]["name"].as_str(), Some("Resolved" | "Closed"));
        if resolved {
            assert_eq!(fields["resolution"]["name"], "Done");
        } else {
            assert_eq!(fields["resolution"], Value::Null);
        }
        let key = issue["key"].as_str().unwrap();
        if key.starts_with("INT-") {
            assert!(fields.get("customfield_10101").is_none());
        } else if key == "HAL-12" {
            // An older service-desk ticket with no request type (JSDCLOUD-15609).
            assert_eq!(fields["customfield_10101"], Value::Null);
        } else {
            let request_type = fields["customfield_10101"]["requestType"]["name"].as_str().unwrap();
            assert!(matches!(request_type, "Something's broken" | "Ask a question" | "Request a change"));
        }
    }
    assert!(statuses.contains("Waiting for support"));
    assert!(statuses.contains("Waiting for customer"));
    assert!(statuses.contains("In progress"));
    assert!(statuses.contains("In QA"));
    assert!(statuses.contains("Pending"));
    assert!(statuses.contains("Pending QA"));
    assert!(statuses.contains("Resolved"));
    assert!(statuses.contains("Closed"));
    assert_eq!(priorities.len(), 4);
    assert!(assignees.contains("me-0001"));
    assert!(assignees.contains("priya-0002"));
    assert!(assignees.contains("john-0003"));
    assert!(assignees.contains("sam-0004"));
    assert!(assignees.contains("aisha-0005"));

    // Some issues' latest public comment is from the customer, some from us.
    async fn latest_public_author(client: &reqwest::Client, server: &MockServer, key: &str) -> String {
        let (_, page) = jira_get(
            client,
            server,
            &format!("/rest/api/3/issue/{key}/comment?maxResults=100&orderBy=-created"),
        )
        .await;
        page["comments"]
            .as_array()
            .unwrap()
            .iter()
            .find(|comment| comment["jsdPublic"] == true)
            .and_then(|comment| comment["author"]["accountType"].as_str())
            .unwrap()
            .to_string()
    }
    assert_eq!(latest_public_author(&client, &server, "HAL-1").await, "customer");
    assert_eq!(latest_public_author(&client, &server, "HAL-2").await, "atlassian");
    assert_eq!(latest_public_author(&client, &server, "BRT-4").await, "customer");
    assert_eq!(latest_public_author(&client, &server, "BRT-2").await, "atlassian");

    // Internal notes are present and marked jsdPublic false on HAL-10.
    let (_, hal10) = jira_get(&client, &server, "/rest/api/3/issue/HAL-10/comment?maxResults=100").await;
    let comments = hal10["comments"].as_array().unwrap();
    assert!(comments.iter().any(|comment| comment["jsdPublic"] == false));
    assert!(comments.iter().any(|comment| comment["jsdPublic"] == true));
    for comment in comments.iter().filter(|comment| comment["jsdPublic"] == false) {
        assert_eq!(comment["author"]["accountType"], "atlassian");
    }

    server.stop().await;
}

#[tokio::test]
async fn standard_fixtures_include_richer_adf() {
    let server = standard_server().await;
    let client = client();
    let issues = search_all(&client, &server, &json!({ "jql": "", "maxResults": 100 })).await;
    let mut found = BTreeSet::new();
    let mut has_stack_trace = false;
    for issue in &issues {
        walk_adf(&issue["fields"]["description"], &mut found);
        let key = issue["key"].as_str().unwrap();
        let (_, comments) =
            jira_get(&client, &server, &format!("/rest/api/3/issue/{key}/comment?maxResults=100")).await;
        for comment in comments["comments"].as_array().unwrap() {
            walk_adf(&comment["body"], &mut found);
            let text = comment["body"].to_string();
            if text.contains("codeBlock") && text.contains(" at ") {
                has_stack_trace = true;
            }
        }
    }
    for expected in ["codeBlock", "blockquote", "bulletList", "link", "mention", "hardBreak"] {
        assert!(found.contains(expected), "missing richer ADF node {expected}, found {found:?}");
    }
    assert!(has_stack_trace, "expected a code block with stack frames");
    server.stop().await;
}

#[tokio::test]
async fn worst_case_extremes_are_served() {
    let server = worst_server().await;
    let state = server.state();
    let client = client();

    let (status, projects) = jira_get(&client, &server, "/rest/api/3/project/search").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(projects["total"], 6);
    let values = projects["values"].as_array().unwrap();
    let brt = values.iter().find(|project| project["key"] == "BRT").unwrap();
    assert_eq!(brt["name"], "Brightwell Foods International Holdings (EMEA) Limited");
    let big = values.iter().find(|project| project["key"] == "BIG").unwrap();
    assert_eq!(big["name"], "Big Batch");
    assert_eq!(big["projectTypeKey"], "software");

    let hal13 = issue(&client, &server, "HAL-13").await;
    let summary = hal13["fields"]["summary"].as_str().unwrap();
    assert_eq!(summary.chars().count(), 90);
    assert!(!summary.chars().any(char::is_whitespace));
    let labels = hal13["fields"]["labels"].as_array().unwrap();
    assert_eq!(labels.len(), 2);
    assert!(labels.iter().all(|label| label.as_str().unwrap().chars().count() == 60));

    let brt11 = issue(&client, &server, "BRT-11").await;
    assert_eq!(brt11["fields"]["summary"].as_str().unwrap().chars().count(), 250);
    assert_eq!(brt11["fields"]["reporter"]["displayName"], "Maximiliana Featherstonehaugh-Worthington");
    assert_eq!(brt11["fields"]["reporter"]["accountType"], "customer");
    assert_eq!(brt11["fields"]["reporter"]["emailAddress"], "maximiliana.worthington@brightwell.example");
    assert_eq!(brt11["fields"]["status"]["name"], "Waiting for third-party vendor response");
    assert_eq!(brt11["fields"]["project"]["name"], "Brightwell Foods International Holdings (EMEA) Limited");
    let brt11_labels = brt11["fields"]["labels"].as_array().unwrap();
    assert_eq!(brt11_labels.len(), 2);
    assert!(brt11_labels.iter().all(|label| label.as_str().unwrap().chars().count() == 60));

    let (_, comments) = jira_get(&client, &server, "/rest/api/3/issue/BRT-11/comment?maxResults=100").await;
    let mut stack_lines = 0;
    let mut urls: Vec<String> = Vec::new();
    fn walk(node: &Value, stack_lines: &mut usize, urls: &mut Vec<String>) {
        match node["type"].as_str() {
            Some("codeBlock") => {
                if let Some(text) = node.pointer("/content/0/text").and_then(Value::as_str) {
                    *stack_lines = (*stack_lines).max(text.lines().count());
                }
            }
            Some("text") => {
                if let Some(text) = node["text"].as_str()
                    && text.starts_with("https://")
                {
                    urls.push(text.to_string());
                }
                if let Some(marks) = node["marks"].as_array() {
                    for mark in marks {
                        if let Some(href) = mark.pointer("/attrs/href").and_then(Value::as_str)
                            && href.starts_with("https://")
                        {
                            urls.push(href.to_string());
                        }
                    }
                }
            }
            _ => {}
        }
        if let Some(children) = node["content"].as_array() {
            for child in children {
                walk(child, stack_lines, urls);
            }
        }
    }
    for comment in comments["comments"].as_array().unwrap() {
        walk(&comment["body"], &mut stack_lines, &mut urls);
    }
    assert_eq!(stack_lines, 40);
    assert!(
        urls.iter().any(|url| url.chars().count() == 200),
        "expected a 200-character URL, saw lengths {:?}",
        urls.iter().map(|url| url.chars().count()).collect::<Vec<_>>()
    );

    // 214 comments, all reachable and unique.
    assert_eq!(state.comment_count("OKA-9"), 214);
    let mut ids = BTreeSet::new();
    let mut start = 0;
    while start < 214 {
        let (_, page) = jira_get(
            &client,
            &server,
            &format!("/rest/api/3/issue/OKA-9/comment?startAt={start}&maxResults=100"),
        )
        .await;
        assert_eq!(page["total"], 214);
        let batch = page["comments"].as_array().unwrap();
        assert!(!batch.is_empty());
        for comment in batch {
            ids.insert(comment["id"].as_str().unwrap().to_string());
        }
        start += batch.len();
    }
    assert_eq!(ids.len(), 214);

    // The long status name is offered as a transition.
    let (_, transitions) = jira_get(&client, &server, "/rest/api/3/issue/HAL-1/transitions").await;
    assert!(
        transitions["transitions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|transition| transition["to"]["name"] == "Waiting for third-party vendor response")
    );

    let (_, count) = jira_post(
        &client,
        &server,
        "/rest/api/3/search/approximate-count",
        &json!({ "jql": "project = BIG" }),
    )
    .await;
    assert_eq!(count["count"], 1284);

    let (_, comments_count) = jira_post(
        &client,
        &server,
        "/rest/api/3/search/approximate-count",
        &json!({ "jql": "project in (HAL, BRT, OKA, MFC, INT, BIG)" }),
    )
    .await;
    assert_eq!(comments_count["count"], 1284 + 49);

    server.stop().await;
}

#[tokio::test]
async fn api_json_contains_no_em_dash_or_arrow() {
    let server = standard_server().await;
    let client = client();
    let mut dumps = Vec::new();
    dumps.push(Value::Array(
        search_all(&client, &server, &json!({ "jql": "", "maxResults": 100, "expand": "changelog" })).await,
    ));
    dumps.push(jira_get(&client, &server, "/rest/api/3/project/search").await.1);
    dumps.push(jira_get(&client, &server, "/rest/servicedeskapi/servicedesk").await.1);
    dumps.push(Value::Array(server.state().worklogs()));
    for (prefix, count) in [("HAL", 12), ("BRT", 10), ("OKA", 8), ("MFC", 5), ("INT", 11)] {
        for number in 1..=count {
            let key = format!("{prefix}-{number}");
            dumps.push(
                jira_get(&client, &server, &format!("/rest/api/3/issue/{key}/comment?maxResults=100"))
                    .await
                    .1,
            );
            dumps.push(jira_get(&client, &server, &format!("/rest/api/3/issue/{key}/editmeta")).await.1);
        }
    }
    for dump in dumps {
        let text = dump.to_string();
        assert!(!text.contains('\u{2014}'), "em dash found in API JSON");
        assert!(!text.contains('\u{2192}'), "arrow found in API JSON");
    }
    server.stop().await;
}
