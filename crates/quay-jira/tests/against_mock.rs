//! The Jira client against the mock server.
#![allow(clippy::unwrap_used)]

use std::collections::HashSet;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use quay_core::{AccountKind, IssueType, NamedChoice};
use quay_jira::{JiraClient, JiraError};
use quay_mock::{Failure, Fixtures, JIRA_EMAIL, JIRA_TOKEN, MockServer};
use secrecy::SecretString;

fn now() -> i64 {
    i64::try_from(SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis()).unwrap()
}

async fn start(f: Fixtures) -> (MockServer, JiraClient) {
    let server = MockServer::start(f).await.unwrap();
    let client = JiraClient::new(&server.base_url(), JIRA_EMAIL, &SecretString::from(JIRA_TOKEN)).unwrap();
    (server, client)
}

#[tokio::test]
async fn myself_and_spaces() {
    let (server, client) = start(Fixtures::standard(now())).await;
    let me = client.myself().await.unwrap();
    assert_eq!(me.user.account_id, "me-0001");
    assert_eq!(me.user.kind, AccountKind::Atlassian);
    assert!(me.time_zone.is_some());

    let spaces = client.spaces().await.unwrap();
    let keys: HashSet<_> = spaces.iter().map(|s| s.key.as_str()).collect();
    for k in ["HAL", "BRT", "OKA", "MFC", "INT"] {
        assert!(keys.contains(k), "missing {k}");
    }
    let hal = spaces.iter().find(|s| s.key == "HAL").unwrap();
    assert!(hal.service_desk_id.is_some());
    let int = spaces.iter().find(|s| s.key == "INT").unwrap();
    assert!(int.service_desk_id.is_none());
    server.stop().await;
}

#[tokio::test]
async fn avatar_colours_from_png_svg_and_unusable_logos() {
    let (server, client) = start(Fixtures::standard(now())).await;
    let spaces = client.spaces().await.unwrap();
    let by_key = |key: &str| spaces.iter().find(|s| s.key == key).unwrap().clone();

    // HAL serves PNG when asked with format=png.
    let hal = by_key("HAL");
    let colour = client.avatar_colour(hal.avatar_url.as_deref().unwrap()).await.unwrap().unwrap();
    assert_eq!(colour.to_hex(), "#e4572e");
    let requests = server.state().requests();
    let avatar_request =
        requests.iter().find(|r| r.method == "GET" && r.path == "/avatar/project/HAL").unwrap();
    assert!(avatar_request.query.contains("s=48"));
    assert!(avatar_request.query.contains("format=png"));
    assert!(avatar_request.headers.get("authorization").is_some_and(|v| v.starts_with("Basic ")));

    // BRT keeps returning SVG; the SVG fill is used.
    let brt = by_key("BRT");
    let colour = client.avatar_colour(brt.avatar_url.as_deref().unwrap()).await.unwrap().unwrap();
    assert_eq!(colour.to_hex(), "#2e7dbd");

    // MFC is black and white; INT 404s. Both yield no colour.
    let mfc = by_key("MFC");
    assert!(client.avatar_colour(mfc.avatar_url.as_deref().unwrap()).await.unwrap().is_none());
    let int = by_key("INT");
    assert!(matches!(
        client.avatar_colour(int.avatar_url.as_deref().unwrap()).await,
        Err(JiraError::NotFound)
    ));

    // Credentials never go to another host.
    assert!(matches!(
        client.avatar_colour("https://evil.example/avatar.png").await,
        Err(JiraError::InvalidSite(_))
    ));
    assert!(matches!(client.avatar_colour("").await, Err(JiraError::InvalidSite(_))));
    server.stop().await;
}

#[tokio::test]
async fn one_avatar_download_returns_colour_and_image_and_default_avatars_keep_an_image() {
    let (server, client) = start(Fixtures::standard(now())).await;
    let spaces = client.spaces().await.unwrap();
    let hal = spaces.iter().find(|s| s.key == "HAL").unwrap();
    server.state().clear_requests();
    let avatar = client.space_avatar(hal.avatar_url.as_deref().unwrap()).await.unwrap();
    assert_eq!(avatar.colour.unwrap().to_hex(), "#e4572e");
    let image = avatar.image.unwrap();
    assert_eq!(image.content_type, "image/png");
    assert!(image.bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47]));
    // Colour and image come from the same single download.
    assert_eq!(server.state().requests().len(), 1);

    // An SVG avatar keeps its bytes and canonical type too.
    let brt = spaces.iter().find(|s| s.key == "BRT").unwrap();
    let avatar = client.space_avatar(brt.avatar_url.as_deref().unwrap()).await.unwrap();
    assert_eq!(avatar.colour.unwrap().to_hex(), "#2e7dbd");
    let image = avatar.image.unwrap();
    assert_eq!(image.content_type, "image/svg+xml");
    assert!(image.bytes.starts_with(b"<svg"));

    // A default/generic project avatar is still a valid image and is kept.
    let default_url = format!("{}/avatar/project/INT?s=48&avatarId=10040", server.base_url());
    let avatar = client.space_avatar(&default_url).await.unwrap();
    assert_eq!(avatar.colour.unwrap().to_hex(), "#6b7480");
    let image = avatar.image.unwrap();
    assert_eq!(image.content_type, "image/svg+xml");
    assert!(image.bytes.starts_with(b"<svg"));
    server.stop().await;
}

#[tokio::test]
async fn wrong_token_is_auth_error() {
    let server = MockServer::start(Fixtures::standard(now())).await.unwrap();
    let client =
        JiraClient::new(&server.base_url(), JIRA_EMAIL, &SecretString::from("nope".to_owned())).unwrap();
    assert!(matches!(client.myself().await, Err(JiraError::Auth)));
    server.stop().await;
}

#[tokio::test]
async fn search_all_pages_through_every_issue_once() {
    let (server, client) = start(Fixtures::worst_case(now())).await;
    let issues = client.search_all("project = BIG", usize::MAX).await.unwrap();
    assert_eq!(issues.len(), 1284);
    let unique: HashSet<_> = issues.iter().map(|i| i.key.clone()).collect();
    assert_eq!(unique.len(), 1284);
    let limited = client.search_all("project = BIG", 150).await.unwrap();
    assert_eq!(limited.len(), 150);
    server.stop().await;
}

#[tokio::test]
async fn issues_map_with_service_desk_fields() {
    let (server, client) = start(Fixtures::standard(now())).await;
    let issues = client.search_all("project = HAL", 500).await.unwrap();
    assert!(!issues.is_empty());
    assert!(issues.iter().all(|i| i.space_key == "HAL"));
    assert!(issues.iter().any(|i| i.request_type.is_some()));
    assert!(issues.iter().any(|i| i.assignee.is_none()));
    assert!(issues.iter().all(|i| i.updated >= i.created));
    let hal1 = issues.iter().find(|i| i.key == "HAL-1").unwrap();
    assert_eq!(
        hal1.request_participants.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
        ["Mark Ellis", "John Ahern"]
    );
    assert!(hal1.approvers.is_empty());
    let hal12 = issues.iter().find(|i| i.key == "HAL-12").unwrap();
    assert!(hal12.request_type.is_none());
    assert_eq!(
        hal12.request_participants.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
        ["Mark Ellis"]
    );
    let hal7 = issues.iter().find(|i| i.key == "HAL-7").unwrap();
    assert_eq!(hal7.status.name, "Pending QA");
    assert_eq!(
        hal7.approvers.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
        ["Priya Nair", "John Ahern"]
    );
    let int1 = client.issue("INT-1").await.unwrap().unwrap();
    assert!(int1.request_participants.is_empty());
    assert!(int1.approvers.is_empty());
    server.stop().await;
}

#[tokio::test]
async fn comments_and_changelog_page_fully() {
    let (server, client) = start(Fixtures::worst_case(now())).await;
    let issue = client.issue("OKA-9").await.unwrap().unwrap();
    let comments = client.comments(&issue.id).await.map_err(|e| e.to_string()).unwrap();
    assert_eq!(comments.len(), 214);
    assert!(comments.windows(2).all(|w| w[0].created <= w[1].created));
    assert!(comments.iter().any(|c| !c.public));
    assert!(comments.iter().all(|c| !c.body_text.is_empty()));
    let history = client.changelog(&issue.id).await.unwrap();
    assert!(history.iter().all(|h| !h.items.is_empty()));
    assert!(client.issue("NOPE-1").await.unwrap().is_none());
    server.stop().await;
}

#[tokio::test]
async fn recovers_from_rate_limit_and_server_errors() {
    let (server, client) = start(Fixtures::standard(now())).await;
    server.state().fail_next(Failure::RateLimited { retry_after_secs: 1 }, 1);
    server.state().fail_next(Failure::ServerError, 1);
    let started = std::time::Instant::now();
    client.myself().await.unwrap();
    assert!(started.elapsed() >= Duration::from_secs(1));
    server.stop().await;
}

#[tokio::test]
async fn gives_up_after_repeated_rate_limits() {
    let (server, client) = start(Fixtures::standard(now())).await;
    server.state().fail_next(Failure::RateLimited { retry_after_secs: 0 }, 10);
    assert!(matches!(client.myself().await, Err(JiraError::RateLimited(_))));
    server.stop().await;
}

#[tokio::test]
async fn unsupported_jql_surfaces_jira_message() {
    let (server, client) = start(Fixtures::standard(now())).await;
    match client.search_all("sprint in openSprints()", 10).await {
        Err(JiraError::Http { status: 400, messages }) => assert!(messages.iter().any(|m| m.contains("JQL"))),
        other => panic!("expected 400, got {other:?}"),
    }
    server.stop().await;
}

#[tokio::test]
async fn stamps_and_batched_keys() {
    let (server, client) = start(Fixtures::worst_case(now())).await;
    let stamps = client.search_stamps("project = BIG", usize::MAX).await.unwrap();
    assert_eq!(stamps.len(), 1284);
    assert!(stamps.iter().all(|s| s.updated > 0 && s.key.starts_with("BIG-")));
    let keys: Vec<String> = stamps.iter().take(250).map(|s| s.key.clone()).collect();
    let issues = client.issues_by_keys(&keys).await.unwrap();
    assert_eq!(issues.len(), 250);
    let stamp = &stamps[0];
    let full = issues.iter().find(|i| i.id == stamp.id).unwrap();
    assert_eq!(full.updated, stamp.updated);
    server.stop().await;
}

#[tokio::test]
async fn request_type_comes_from_the_discovered_field_not_10010() {
    // On the mock, like on real sites, 10010 holds an Epic colour string on
    // software issues and the request type lives on another id.
    let (server, client) = start(Fixtures::standard(now())).await;
    assert_eq!(client.request_type_field().await.unwrap().as_deref(), Some(quay_mock::REQUEST_TYPE_FIELD));
    let all = client.search_all("project in (HAL, INT)", 500).await.unwrap();
    assert!(all.iter().any(|i| i.space_key == "INT"));
    assert!(all.iter().filter(|i| i.space_key == "HAL").any(|i| i.request_type.is_some()));
    assert!(all.iter().filter(|i| i.space_key == "INT").all(|i| i.request_type.is_none()));
    // Looked up once per client.
    server.state().clear_requests();
    client.search_all("project = HAL", 5).await.unwrap();
    assert!(server.state().requests().iter().all(|r| r.path != "/rest/api/3/field"));
    server.stop().await;
}

#[tokio::test]
async fn transitions_priorities_and_assignable_users() {
    let (server, client) = start(Fixtures::standard(now())).await;
    assert!(client.transitions("HAL-1").await.unwrap().iter().any(|t| t.name == "Resolved" && t.has_screen));
    server.state().clear_requests();
    let transitions = client.transitions("HAL-1").await.unwrap();
    let resolved = transitions.iter().find(|t| t.name == "Resolved").unwrap();
    assert!(resolved.has_screen);
    let closed = transitions.iter().find(|t| t.name == "Closed").unwrap();
    assert!(!closed.has_screen);
    assert!(transitions.iter().all(|t| t.to.name != "Waiting for support"));
    let requests = server.state().requests();
    let transition_request = requests
        .iter()
        .find(|r| r.method == "GET" && r.path == "/rest/api/3/issue/HAL-1/transitions")
        .unwrap();
    assert_eq!(transition_request.query, "expand=transitions.fields");

    let priorities = client.priorities("HAL-1").await.unwrap();
    assert_eq!(
        priorities.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(),
        ["Highest", "High", "Medium", "Low"]
    );
    assert_eq!(priorities[0].id, "1");

    let users = client.assignable_users("HAL-1", "pri").await.unwrap();
    assert_eq!(users.len(), 1);
    assert_eq!(users[0].account_id, "priya-0002");
    assert_eq!(users[0].display_name, "Priya Nair");
    let by_email = client.assignable_users("HAL-1", "john.ahern@").await.unwrap();
    assert_eq!(by_email.len(), 1);
    assert_eq!(by_email[0].account_id, "john-0003");
    let requests = server.state().requests();
    let assignable = requests
        .iter()
        .find(|r| r.method == "GET" && r.path == "/rest/api/3/user/assignable/search")
        .unwrap();
    assert_eq!(assignable.query, "issueKey=HAL-1&query=pri&maxResults=20");
    server.stop().await;
}

#[tokio::test]
async fn writes_send_exact_requests_and_change_state() {
    let (server, client) = start(Fixtures::standard(now())).await;
    let state = server.state();

    state.clear_requests();
    client.transition_issue("HAL-1", "3").await.unwrap();
    let requests = state.requests();
    let request = requests
        .iter()
        .find(|r| r.method == "POST" && r.path == "/rest/api/3/issue/HAL-1/transitions")
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&request.body).unwrap(),
        serde_json::json!({ "transition": { "id": "3" } })
    );
    assert_eq!(client.issue("HAL-1").await.unwrap().unwrap().status.name, "In progress");

    state.clear_requests();
    client.assign_issue("HAL-1", Some("priya-0002")).await.unwrap();
    let requests = state.requests();
    let request =
        requests.iter().find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1/assignee").unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&request.body).unwrap(),
        serde_json::json!({ "accountId": "priya-0002" })
    );
    assert_eq!(client.issue("HAL-1").await.unwrap().unwrap().assignee.unwrap().account_id, "priya-0002");

    state.clear_requests();
    client.assign_issue("HAL-1", None).await.unwrap();
    let requests = state.requests();
    let request =
        requests.iter().find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1/assignee").unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&request.body).unwrap(),
        serde_json::json!({ "accountId": null })
    );
    assert!(client.issue("HAL-1").await.unwrap().unwrap().assignee.is_none());

    state.clear_requests();
    client.set_issue_priority("HAL-1", "1").await.unwrap();
    let requests = state.requests();
    let request = requests.iter().find(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1").unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&request.body).unwrap(),
        serde_json::json!({ "fields": { "priority": { "id": "1" } } })
    );
    assert_eq!(client.issue("HAL-1").await.unwrap().unwrap().priority.unwrap().name, "Highest");

    state.clear_requests();
    client.add_request_comment("HAL-1", "Line one\n\nLine two", true).await.unwrap();
    let requests = state.requests();
    let request = requests
        .iter()
        .find(|r| r.method == "POST" && r.path == "/rest/servicedeskapi/request/HAL-1/comment")
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&request.body).unwrap(),
        serde_json::json!({ "body": "Line one\n\nLine two", "public": true })
    );

    state.clear_requests();
    let adf = quay_jira::adf::from_plain_text("Fixed\nPlease retest\n\nThanks");
    client.add_issue_comment("INT-1", &adf).await.unwrap();
    let requests = state.requests();
    let request =
        requests.iter().find(|r| r.method == "POST" && r.path == "/rest/api/3/issue/INT-1/comment").unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&request.body).unwrap(),
        serde_json::json!({ "body": adf })
    );
    let issue = client.issue("INT-1").await.unwrap().unwrap();
    let comments = client.comments(&issue.id).await.unwrap();
    let newest = comments.last().unwrap();
    assert!(newest.public);
    assert!(newest.body_text.contains("Please retest"));
    assert!(newest.body_text.contains("Thanks"));

    // Formatted request comments go to the platform endpoint; internal notes
    // carry the sd.public.comment property.
    for public in [false, true] {
        state.clear_requests();
        let doc = quay_jira::adf::from_plain_text(if public { "Reply" } else { "Note" });
        client.add_request_comment_adf("HAL-1", &doc, public).await.unwrap();
        let requests = state.requests();
        assert!(requests.iter().all(|r| !r.path.starts_with("/rest/servicedeskapi/request/")));
        let request = requests
            .iter()
            .find(|r| r.method == "POST" && r.path == "/rest/api/3/issue/HAL-1/comment")
            .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&request.body).unwrap(),
            serde_json::json!({
                "body": doc,
                "properties": [{ "key": "sd.public.comment", "value": { "internal": !public } }],
            })
        );
        let issue = client.issue("HAL-1").await.unwrap().unwrap();
        let newest = client.comments(&issue.id).await.unwrap().pop().unwrap();
        assert_eq!(newest.public, public);
    }

    // HAL-12 is an older service-desk issue with no request type.
    let old_issue = client.issue("HAL-12").await.unwrap().unwrap();
    assert!(old_issue.request_type.is_none());
    match client.add_request_comment("HAL-12", "No request type", true).await {
        Err(JiraError::NotFound) => {}
        other => panic!("expected the request comment endpoint to return 404, got {other:?}"),
    }
    for public in [false, true] {
        state.clear_requests();
        let doc = quay_jira::adf::from_plain_text(if public { "Old reply" } else { "Old note" });
        client.add_request_comment_adf("HAL-12", &doc, public).await.unwrap();
        let requests = state.requests();
        assert!(requests.iter().all(|r| !r.path.starts_with("/rest/servicedeskapi/request/")));
        let request = requests
            .iter()
            .find(|r| r.method == "POST" && r.path == "/rest/api/3/issue/HAL-12/comment")
            .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&request.body).unwrap(),
            serde_json::json!({
                "body": doc,
                "properties": [{ "key": "sd.public.comment", "value": { "internal": !public } }],
            })
        );
        let newest = client.comments(&old_issue.id).await.unwrap().pop().unwrap();
        assert_eq!(newest.public, public);
        assert!(newest.body_text.contains(if public { "Old reply" } else { "Old note" }));
    }

    match client.transition_issue("HAL-1", "999").await {
        Err(JiraError::Http { status: 400, messages }) => {
            assert!(messages.iter().any(|m| m.contains("Transition id is not valid")));
        }
        other => panic!("expected a 400 to http error, got {other:?}"),
    }
    server.stop().await;
}

#[tokio::test]
async fn quick_action_lookups_load_from_the_site_and_cache() {
    let (server, client) = start(Fixtures::standard(now())).await;
    let state = server.state();

    let all = client.statuses(&[]).await.unwrap();
    let names: Vec<&str> = all.iter().map(|s| s.name.as_str()).collect();
    assert!(names.contains(&"Waiting for customer"));
    assert!(names.contains(&"In progress"));
    assert!(names.contains(&"Resolved"));
    let unique: HashSet<&str> = names.iter().copied().collect();
    assert_eq!(unique.len(), names.len());

    state.clear_requests();
    let scoped = client.statuses(&["HAL".into(), "BRT".into()]).await.unwrap();
    let scoped_names: Vec<&str> = scoped.iter().map(|s| s.name.as_str()).collect();
    assert_eq!(scoped_names.iter().copied().collect::<HashSet<_>>().len(), scoped_names.len());
    assert!(scoped_names.contains(&"In QA"));
    let requests = state.requests();
    let paths: Vec<&str> = requests.iter().map(|r| r.path.as_str()).collect();
    assert_eq!(paths, ["/rest/api/3/project/BRT/statuses", "/rest/api/3/project/HAL/statuses"]);

    state.clear_requests();
    let cached = client.statuses(&["brt".into(), " hal ".into()]).await.unwrap();
    assert_eq!(cached, scoped);
    assert!(state.requests().is_empty(), "status lookups are cached for the session");

    state.clear_requests();
    let people = client.search_users("pri", &[]).await.unwrap();
    assert_eq!(people.len(), 1);
    assert_eq!(people[0].account_id, "priya-0002");
    let request = &state.requests()[0];
    assert_eq!(request.path, "/rest/api/3/user/search");
    assert!(request.query.contains("query=pri"));

    state.clear_requests();
    assert_eq!(client.search_users("pri", &[]).await.unwrap(), people);
    assert!(state.requests().is_empty(), "people searches are cached");

    // Customers and deactivated agents never come back from people search.
    let former = client.search_users("Former", &[]).await.unwrap();
    assert!(former.is_empty());
    let scoped_people = client.search_users("", &["HAL".into(), "BRT".into()]).await.unwrap();
    assert_eq!(scoped_people.len(), 5);
    assert!(scoped_people.iter().all(|user| user.kind == AccountKind::Atlassian));
    assert!(scoped_people.iter().all(|user| user.display_name != "Former Colleague"));
    let requests = state.requests();
    assert!(requests.iter().any(|r| r.path == "/rest/api/3/user/assignable/multiProjectSearch"));

    let priorities = client.all_priorities().await.unwrap();
    assert_eq!(
        priorities.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(),
        ["Highest", "High", "Medium", "Low"]
    );
    state.clear_requests();
    assert_eq!(client.all_priorities().await.unwrap(), priorities);
    assert!(state.requests().is_empty(), "priorities are cached");

    let resolutions = client.resolutions().await.unwrap();
    let names: Vec<&str> = resolutions.iter().map(|r| r.name.as_str()).collect();
    assert_eq!(names, ["Done", "Duplicate", "Won't do", "Cannot reproduce"]);
    state.clear_requests();
    assert_eq!(client.resolutions().await.unwrap(), resolutions);
    assert!(state.requests().is_empty(), "resolutions are cached");

    let fields = client.user_fields().await.unwrap();
    assert_eq!(fields.len(), 4);
    assert_eq!(fields[0].id, "customfield_10050");
    assert_eq!(fields[0].name, "Approvers");
    assert!(fields[0].multi);
    assert_eq!(fields[1].id, "customfield_10051");
    assert_eq!(fields[1].name, "Reviewer");
    assert!(!fields[1].multi);
    assert_eq!(fields[2].id, "customfield_10061");
    assert_eq!(fields[2].name, "Request participants");
    assert!(fields[2].multi);
    assert_eq!(fields[3].id, "customfield_10079");
    assert_eq!(fields[3].name, "Reviewers");
    assert!(fields[3].multi);
    state.clear_requests();
    assert_eq!(client.user_fields().await.unwrap(), fields);
    assert!(state.requests().is_empty(), "user fields are cached");

    let transitions = client.transitions("HAL-1").await.unwrap();
    let resolved = transitions.iter().find(|t| t.to.name == "Resolved").unwrap();
    let resolution = resolved.fields.iter().find(|f| f.key == "resolution").unwrap();
    assert!(resolution.required && !resolution.has_default);
    assert_eq!(resolution.schema_type, "resolution");
    assert_eq!(resolution.allowed_values.len(), 4);

    let brt = client.editmeta("BRT-1").await.unwrap();
    assert!(brt.fields.iter().any(|f| f.key == "customfield_10050"));
    assert!(brt.fields.iter().any(|f| f.key == "customfield_10051"));
    assert!(!brt.fields.iter().any(|f| f.key == "resolution"));
    let int = client.editmeta("INT-1").await.unwrap();
    let resolution = int.fields.iter().find(|f| f.key == "resolution").unwrap();
    assert_eq!(resolution.allowed_values.len(), 4);
    let hal = client.priorities("HAL-1").await.unwrap();
    assert_eq!(hal.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(), ["Highest", "High", "Medium", "Low"]);

    let values =
        client.issue_field_values("HAL-1", &["customfield_10050".into(), "resolution".into()]).await.unwrap();
    assert_eq!(values["customfield_10050"], serde_json::json!([]));
    assert!(values.get("resolution").is_some_and(|v| v.is_null()));
    server.stop().await;
}

#[tokio::test]
async fn sidebar_fields_options_and_participants_come_from_documented_endpoints() {
    let (server, client) = start(Fixtures::standard(now())).await;
    let state = server.state();

    let hal = client.issue("HAL-1").await.unwrap().unwrap();
    assert_eq!(hal.components, [NamedChoice { id: "10102".into(), name: "Dispatch App".into() }]);
    assert_eq!(hal.fix_versions, [NamedChoice { id: "20102".into(), name: "2027.01".into() }]);
    assert_eq!(hal.due_date.as_deref(), Some("2027-01-15"));
    assert_eq!(hal.organizations, ["Halden Logistics"]);
    assert_eq!(
        hal.request_participants.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
        ["Mark Ellis", "John Ahern"]
    );
    assert!(hal.approvers.is_empty());
    assert_eq!(client.request_participants_field().await.unwrap().as_deref(), Some("customfield_10061"));
    assert_eq!(client.request_participants_fields().await.unwrap(), ["customfield_10061"]);
    assert_eq!(client.approvers_field().await.unwrap().as_deref(), Some("customfield_10050"));
    assert_eq!(client.approvers_fields().await.unwrap(), ["customfield_10050"]);
    let old_issue = client.issue("HAL-12").await.unwrap().unwrap();
    assert!(old_issue.request_type.is_none());
    assert_eq!(
        old_issue.request_participants.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
        ["Mark Ellis"]
    );
    let hal7 = client.issue("HAL-7").await.unwrap().unwrap();
    assert_eq!(hal7.status.name, "Pending QA");
    assert_eq!(
        hal7.approvers.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
        ["Priya Nair", "John Ahern"]
    );

    let participants = client.request_participants("HAL-1").await.unwrap();
    assert_eq!(
        participants.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(),
        ["Mark Ellis", "John Ahern"]
    );
    let requests = state.requests();
    let participant_request = requests
        .iter()
        .find(|r| r.method == "GET" && r.path == "/rest/servicedeskapi/request/HAL-1/participant")
        .unwrap();
    assert!(participant_request.query.contains("start=0"));
    assert!(participant_request.query.contains("limit=50"));
    assert!(matches!(client.request_participants("INT-1").await, Err(JiraError::NotFound)));
    // JSDCLOUD-15609: no request type means the request endpoint 404s.
    assert!(matches!(client.request_participants("HAL-12").await, Err(JiraError::NotFound)));

    // editmeta carries the editable sidebar fields and keeps groups/operations.
    let hal_meta = client.editmeta("HAL-1").await.unwrap();
    let labels = hal_meta.fields.iter().find(|f| f.key == "labels").unwrap();
    assert_eq!(labels.operations, ["set", "add", "remove"]);
    let components = hal_meta.fields.iter().find(|f| f.key == "components").unwrap();
    assert_eq!(components.allowed_values.len(), 3);
    let versions = hal_meta.fields.iter().find(|f| f.key == "fixVersions").unwrap();
    assert_eq!(versions.allowed_values.len(), 2);
    assert!(hal_meta.fields.iter().any(|f| f.key == "duedate" && f.schema_type == "date"));
    assert!(hal_meta.fields.iter().any(|f| f.key == "reporter" && f.schema_type == "user"));
    let participants_field = hal_meta
        .fields
        .iter()
        .find(|f| f.schema_custom.as_deref() == Some("com.atlassian.servicedesk:sd-request-participants"))
        .unwrap();
    assert_eq!(participants_field.operations, ["set", "add", "remove"]);
    let approvers_field = hal_meta
        .fields
        .iter()
        .find(|f| f.schema_custom.as_deref() == Some("com.atlassian.servicedesk:sd-approvers"))
        .unwrap();
    assert_eq!(approvers_field.operations, ["set", "add", "remove"]);
    assert!(!hal_meta.fields.iter().any(|f| f.key == "resolution"));

    // Resolution is only on the one fixture issue's edit screen.
    assert!(!client.editmeta("INT-2").await.unwrap().fields.iter().any(|f| f.key == "resolution"));
    let int1 = client.editmeta("INT-1").await.unwrap();
    let resolution = int1.fields.iter().find(|f| f.key == "resolution").unwrap();
    assert_eq!(resolution.operations, ["set"]);
    assert_eq!(resolution.allowed_values.len(), 4);

    // Label suggestions use GET /rest/api/3/jql/autocompletedata/suggestions.
    state.clear_requests();
    let suggestions = client.label_suggestions("sca").await.unwrap();
    assert_eq!(suggestions, ["scanner"]);
    let requests = state.requests();
    let suggestions_request = requests
        .iter()
        .find(|r| r.method == "GET" && r.path == "/rest/api/3/jql/autocompletedata/suggestions")
        .unwrap();
    let query: std::collections::HashMap<_, _> =
        url::form_urlencoded::parse(suggestions_request.query.as_bytes()).into_owned().collect();
    assert_eq!(query.get("fieldName").map(String::as_str), Some("labels"));
    assert_eq!(query.get("fieldValue").map(String::as_str), Some("sca"));
    assert!(client.label_suggestions("no-such-label-xyz").await.unwrap().is_empty());

    // Field writes go through PUT /rest/api/3/issue/{key} and never retry a 5xx.
    state.clear_requests();
    state.fail_next_on("PUT", "/rest/api/3/issue/HAL-1", Failure::ServerError, 1);
    assert!(
        client
            .update_issue_fields_once("HAL-1", &serde_json::json!({ "fields": { "duedate": "2027-12-01" } }))
            .await
            .is_err()
    );
    let puts =
        state.requests().iter().filter(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1").count();
    assert_eq!(puts, 1, "a failed field write is not sent twice");
    server.stop().await;
}

#[tokio::test]
async fn reporter_candidates_include_customers_and_exclude_apps_and_inactive_users() {
    let (server, client) = start(Fixtures::standard(now())).await;
    let state = server.state();

    let customers = client.reporter_candidates("mark").await.unwrap();
    assert_eq!(customers.len(), 1);
    assert_eq!(customers[0].display_name, "Mark Ellis");
    assert_eq!(customers[0].kind, AccountKind::Customer);
    let agents = client.reporter_candidates("priya").await.unwrap();
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0].kind, AccountKind::Atlassian);
    assert!(client.reporter_candidates("Automation").await.unwrap().is_empty(), "app accounts are hidden");
    assert!(client.reporter_candidates("Former").await.unwrap().is_empty(), "inactive users are hidden");

    state.clear_requests();
    assert!(client.reporter_candidates("   ").await.unwrap().is_empty());
    assert!(state.requests().is_empty(), "an empty query sends no request");

    state.clear_requests();
    client.reporter_candidates("mark").await.unwrap();
    let request = &state.requests()[0];
    assert_eq!(request.path, "/rest/api/3/user/search");
    assert_eq!(request.query, "query=mark&maxResults=20");
    server.stop().await;
}

#[tokio::test]
async fn non_idempotent_writes_are_never_retried_on_server_errors() {
    let (server, client) = start(Fixtures::standard(now())).await;
    let state = server.state();

    state.fail_next_on("POST", "/comment", Failure::ServerError, 1);
    assert!(client.add_request_comment("HAL-1", "Hello", true).await.is_err());
    let requests = state.requests();
    let comment_attempts =
        requests.iter().filter(|r| r.method == "POST" && r.path.ends_with("/comment")).count();
    assert_eq!(comment_attempts, 1, "a failed comment is sent once");

    state.clear_requests();
    state.fail_next_on("POST", "/transitions", Failure::ServerError, 1);
    assert!(client.transition_issue("HAL-1", "3").await.is_err());
    let requests = state.requests();
    let transition_attempts =
        requests.iter().filter(|r| r.method == "POST" && r.path.ends_with("/transitions")).count();
    assert_eq!(transition_attempts, 1, "a failed transition is sent once");

    // PUTs are idempotent and may retry a transient server error.
    state.clear_requests();
    state.fail_next_on("PUT", "/assignee", Failure::ServerError, 1);
    client.assign_issue("HAL-1", Some("priya-0002")).await.unwrap();
    assert_eq!(client.issue("HAL-1").await.unwrap().unwrap().assignee.unwrap().account_id, "priya-0002");

    // A transition with fields sends them in the body.
    state.clear_requests();
    client
        .transition_issue_with_fields("HAL-1", "6", &serde_json::json!({ "resolution": { "id": "1" } }))
        .await
        .unwrap();
    let requests = state.requests();
    let post = requests.iter().find(|r| r.method == "POST" && r.path.ends_with("/transitions")).unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&post.body).unwrap(),
        serde_json::json!({ "transition": { "id": "6" }, "fields": { "resolution": { "id": "1" } } })
    );
    let issue = client.issue("HAL-1").await.unwrap().unwrap();
    assert_eq!(issue.status.name, "Resolved");
    assert_eq!(issue.resolution.as_deref(), Some("Done"));
    server.stop().await;
}

#[tokio::test]
async fn only_single_issue_fetch_requests_attachments() {
    let (server, client) = start(Fixtures::standard(now())).await;
    let _ = client.issue("HAL-1").await.unwrap();
    let _ = client.search_all("project = HAL", 10).await.unwrap();
    let requests = server.state().requests();
    let issue_request =
        requests.iter().find(|r| r.method == "GET" && r.path == "/rest/api/3/issue/HAL-1").unwrap();
    let issue_fields = url::form_urlencoded::parse(issue_request.query.as_bytes())
        .find_map(|(key, value)| (key == "fields").then_some(value))
        .unwrap();
    assert!(issue_fields.split(',').any(|field| field == "attachment"));
    let search_request =
        requests.iter().find(|r| r.method == "POST" && r.path == "/rest/api/3/search/jql").unwrap();
    let body: serde_json::Value = serde_json::from_str(&search_request.body).unwrap();
    let fields = body["fields"].as_array().unwrap();
    assert!(fields.iter().all(|f| f.as_str() != Some("attachment")));

    assert!(matches!(client.attachment_content("12a").await, Err(JiraError::Decode(_))));
    assert!(matches!(client.attachment_content("999999").await, Err(JiraError::NotFound)));
    server.stop().await;
}

#[tokio::test]
async fn search_rows_and_issues_carry_issue_type_and_hierarchy() {
    let (server, client) = start(Fixtures::standard(now())).await;

    let epic = client.issue("INT-6").await.unwrap().unwrap();
    assert_eq!(epic.issue_type, Some(IssueType { name: "Epic".to_owned(), hierarchy_level: 1 }));
    let task = client.issue("INT-7").await.unwrap().unwrap();
    assert_eq!(task.issue_type, Some(IssueType { name: "Task".to_owned(), hierarchy_level: 0 }));

    let rows = client.search_row_page("parent = \"INT-6\" ORDER BY Rank ASC", None, 100).await.unwrap();
    let keys: Vec<&str> = rows.rows.iter().map(|row| row.issue.key.as_str()).collect();
    assert_eq!(keys, ["INT-7", "INT-8", "INT-9", "INT-10", "INT-11"]);
    assert_eq!(rows.next, None);
    assert!(rows.rows.iter().all(|row| row.issue_type.as_deref() == Some("Task")));
    assert!(
        rows.rows.iter().any(
            |row| row.issue.issue_type == Some(IssueType { name: "Task".to_owned(), hierarchy_level: 0 })
        )
    );
    let mixed = client.search_row_page("project = INT ORDER BY Rank ASC", None, 100).await.unwrap();
    let epic_row = mixed.rows.iter().find(|row| row.issue.key == "INT-6").unwrap();
    assert_eq!(epic_row.issue_type.as_deref(), Some("Epic"));
    assert_eq!(epic_row.issue.issue_type.as_ref().map(|t| t.hierarchy_level), Some(1));

    let requests = server.state().requests();
    let search = requests
        .iter()
        .find(|request| request.method == "POST" && request.path == "/rest/api/3/search/jql")
        .unwrap();
    let body: serde_json::Value = serde_json::from_str(&search.body).unwrap();
    assert_eq!(body["jql"], "parent = \"INT-6\" ORDER BY Rank ASC");
    assert!(body["fields"].as_array().unwrap().iter().any(|field| field == "issuetype"));
    server.stop().await;
}

#[tokio::test]
async fn duplicate_approvers_fields_are_discovered_and_written_by_editmeta_key() {
    let (server, client) = start(Fixtures::standard(now())).await;
    server.state().use_second_approvers_field();
    assert_eq!(client.approvers_fields().await.unwrap(), ["customfield_10050", "customfield_10062"]);
    assert_eq!(client.approvers_field().await.unwrap().as_deref(), Some("customfield_10050"));
    let meta = client.editmeta("HAL-1").await.unwrap();
    let approvers = meta
        .fields
        .iter()
        .find(|field| field.schema_custom.as_deref() == Some("com.atlassian.servicedesk:sd-approvers"))
        .unwrap();
    assert_eq!(approvers.key, "customfield_10062");
    client
        .update_issue_fields_once(
            "HAL-1",
            &serde_json::json!({ "update": { "customfield_10062": [
                { "add": { "accountId": "aisha-0005" } }
            ] } }),
        )
        .await
        .unwrap();
    // List-style reads prefer the first discovered sd-approvers field and
    // never merge another duplicate's people, while the ticket's exact
    // editmeta key reads the field that was written.
    let preferred = client.issue("HAL-1").await.unwrap().unwrap();
    assert!(preferred.approvers_known);
    assert!(preferred.approvers.is_empty());
    let exact = client
        .issue_with_attachments_for_fields("HAL-1", Some("customfield_10062"), None)
        .await
        .unwrap()
        .unwrap()
        .issue;
    assert!(exact.approvers_known);
    assert_eq!(exact.approvers.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(), ["aisha-0005"]);
    server.stop().await;
}

#[tokio::test]
async fn picker_approvers_site_discovers_11300_reads_pending_qa_and_writes_operations() {
    let (server, client) = start(Fixtures::picker_approvers(now())).await;
    let state = server.state();

    assert_eq!(client.approvers_field().await.unwrap().as_deref(), Some("customfield_11300"));
    assert_eq!(client.approvers_fields().await.unwrap(), ["customfield_11300"]);
    assert_eq!(client.request_participants_fields().await.unwrap(), ["customfield_10500"]);

    // The field list has no sd-approvers field: the picker Approvers field is
    // discovered alongside JSM's Approvals record and Approver groups, which
    // are not offered as editable Approvers fields on the ticket.
    let meta = client.editmeta("HAL-7").await.unwrap();
    let approvers = meta.fields.iter().find(|f| f.key == "customfield_11300").unwrap();
    assert_eq!(approvers.name, "Approvers");
    assert_eq!(approvers.schema_type, "array");
    assert_eq!(approvers.schema_items.as_deref(), Some("user"));
    assert_eq!(
        approvers.schema_custom.as_deref(),
        Some("com.atlassian.jira.plugin.system.customfieldtypes:multiuserpicker")
    );
    assert_eq!(approvers.operations, ["set", "add", "remove"]);
    assert!(meta.fields.iter().all(|f| f.key != "customfield_10900"));
    assert!(meta.fields.iter().all(|f| f.key != "customfield_11808"));

    let user_fields = client.user_fields().await.unwrap();
    let approver_field = user_fields.iter().find(|f| f.id == "customfield_11300").unwrap();
    assert_eq!(approver_field.name, "Approvers");
    assert!(approver_field.multi);

    let hal7 = client.issue("HAL-7").await.unwrap().unwrap();
    assert_eq!(hal7.status.name, "Pending QA");
    assert!(hal7.approvers_known);
    assert_eq!(hal7.approvers.iter().map(|u| u.display_name.as_str()).collect::<Vec<_>>(), ["Priya Nair"]);
    let history = client.changelog(&hal7.id).await.unwrap();
    assert!(
        history.iter().any(|entry| entry
            .items
            .iter()
            .any(|item| { item.field == "Approvers" && item.to.as_deref() == Some("Priya Nair") })),
        "{history:?}"
    );
    assert!(state.requests().iter().any(|r| {
        r.method == "GET" && r.path == "/rest/api/3/issue/HAL-7" && r.query.contains("customfield_11300")
    }));

    // Writes use the same add/remove accountId update operations as other
    // multi-user pickers; unknown users and the Approvals field are refused.
    client
        .update_issue_fields_once(
            "HAL-7",
            &serde_json::json!({ "update": { "customfield_11300": [
                { "add": { "accountId": "john-0003" } }
            ] } }),
        )
        .await
        .unwrap();
    let hal7 = client.issue("HAL-7").await.unwrap().unwrap();
    assert_eq!(
        hal7.approvers.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
        ["priya-0002", "john-0003"]
    );
    client
        .update_issue_fields_once(
            "HAL-7",
            &serde_json::json!({ "update": { "customfield_11300": [
                { "remove": { "accountId": "priya-0002" } }
            ] } }),
        )
        .await
        .unwrap();
    let hal7 = client.issue("HAL-7").await.unwrap().unwrap();
    assert_eq!(hal7.approvers.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(), ["john-0003"]);
    assert!(
        client
            .update_issue_fields_once(
                "HAL-7",
                &serde_json::json!({ "update": { "customfield_10900": [
                    { "add": { "accountId": "john-0003" } }
                ] } }),
            )
            .await
            .is_err()
    );
    assert!(
        client
            .update_issue_fields_once(
                "HAL-7",
                &serde_json::json!({ "update": { "customfield_11300": [
                    { "add": { "accountId": "ghost" } }
                ] } }),
            )
            .await
            .is_err()
    );
    server.stop().await;
}

#[tokio::test]
async fn people_field_writes_use_update_operations_or_set_with_strict_mock_validation() {
    let (server, client) = start(Fixtures::standard(now())).await;
    let state = server.state();

    // HAL offers add/remove operations for both people fields.
    client
        .update_issue_fields_once(
            "HAL-1",
            &serde_json::json!({ "update": { "customfield_10061": [
                { "add": { "accountId": "priya-0002" } },
                { "remove": { "accountId": "cust-0001" } }
            ] } }),
        )
        .await
        .unwrap();
    let hal = client.issue("HAL-1").await.unwrap().unwrap();
    assert_eq!(
        hal.request_participants.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
        ["john-0003", "priya-0002"]
    );
    client
        .update_issue_fields_once(
            "HAL-1",
            &serde_json::json!({ "update": { "customfield_10050": [
                { "add": { "accountId": "priya-0002" } },
                { "add": { "id": "aisha-0005" } },
                { "remove": { "id": "john-0003" } }
            ] } }),
        )
        .await
        .unwrap();
    let hal = client.issue("HAL-1").await.unwrap().unwrap();
    assert_eq!(
        hal.approvers.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
        ["priya-0002", "aisha-0005"]
    );

    // BRT only lists set for Request participants, so add/remove are strict
    // screen errors there while setting the full list works.
    let error = client
        .update_issue_fields_once(
            "BRT-1",
            &serde_json::json!({ "update": { "customfield_10061": [
                { "add": { "accountId": "aisha-0005" } }
            ] } }),
        )
        .await
        .unwrap_err();
    assert!(format!("{error:?}").contains("customfield_10061"), "{error:?}");
    client
        .update_issue_fields_once(
            "BRT-1",
            &serde_json::json!({ "fields": { "customfield_10061": [
                { "accountId": "me-0001" },
                { "id": "aisha-0005" }
            ] } }),
        )
        .await
        .unwrap();
    let brt = client.issue("BRT-1").await.unwrap().unwrap();
    assert_eq!(
        brt.request_participants.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
        ["me-0001", "aisha-0005"]
    );

    // Both `accountId` and `id` are accepted, but unknown users, missing ids
    // and malformed user values are refused before any change.
    for body in [
        serde_json::json!({ "update": { "customfield_10061": [{ "add": { "accountId": "ghost" } }] } }),
        serde_json::json!({ "update": { "customfield_10061": [{ "add": { "id": "ghost" } }] } }),
        serde_json::json!({ "update": { "customfield_10061": [{ "add": {} }] } }),
        serde_json::json!({ "fields": { "customfield_10061": [{ "id": "" }] } }),
        serde_json::json!({ "fields": { "customfield_10050": [{ "name": "Priya Nair" }] } }),
    ] {
        assert!(client.update_issue_fields_once("HAL-1", &body).await.is_err(), "{body}");
    }
    let hal = client.issue("HAL-1").await.unwrap().unwrap();
    assert_eq!(
        hal.request_participants.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
        ["john-0003", "priya-0002"]
    );
    assert_eq!(
        hal.approvers.iter().map(|u| u.account_id.as_str()).collect::<Vec<_>>(),
        ["priya-0002", "aisha-0005"]
    );
    assert!(state.requests().iter().any(|r| r.method == "PUT" && r.path == "/rest/api/3/issue/HAL-1"));
    server.stop().await;
}

#[tokio::test]
async fn mock_custom_fields_use_real_shapes_and_validate_like_jira() {
    let (server, client) = start(Fixtures::standard(now())).await;
    let catalog = client.field_catalog().await.unwrap();
    let def = |id: &str| catalog.iter().find(|field| field.id == id).unwrap();
    assert_eq!(def("customfield_10070").schema_type, "string");
    assert_eq!(
        def("customfield_10070").schema_custom.as_deref(),
        Some("com.atlassian.jira.plugin.system.customfieldtypes:textfield")
    );
    assert_eq!(def("customfield_10071").schema_type, "number");
    assert_eq!(def("customfield_10072").schema_type, "option");
    assert_eq!(def("customfield_10073").schema_items.as_deref(), Some("option"));
    assert_eq!(def("customfield_10074").schema_type, "string");
    assert_eq!(def("customfield_10075").schema_type, "datetime");
    assert_eq!(def("customfield_10076").schema_type, "option-with-child");
    assert_eq!(def("customfield_10077").schema_type, "sd-servicelevelagreement");
    assert_eq!(def("io.tempo.jira__account").schema_type, "option2");
    assert_eq!(
        def("customfield_10051").schema_custom.as_deref(),
        Some("com.atlassian.jira.plugin.system.customfieldtypes:userpicker")
    );
    assert_eq!(def("customfield_10079").schema_type, "user");
    assert_eq!(def("customfield_10079").schema_items, None);
    assert!(def("customfield_10079").multi);
    assert_eq!(def("customfield_10080").schema_type, "array");
    assert_eq!(def("customfield_10080").schema_items.as_deref(), Some("string"));

    // Supported writes in each Jira shape are accepted and read back,
    // including `update: { field: [{ set: ... }] }` and add/remove for
    // labels and multi-select.
    for body in [
        serde_json::json!({ "fields": { "customfield_10070": "BK-9000" } }),
        serde_json::json!({ "fields": { "customfield_10071": 42.5 } }),
        serde_json::json!({ "fields": { "customfield_10072": { "id": "103" } } }),
        serde_json::json!({ "fields": { "customfield_10072": { "value": "High" } } }),
        serde_json::json!({ "fields": { "customfield_10073": [{ "id": "201" }, { "id": "202" }] } }),
        serde_json::json!({ "fields": { "customfield_10074": "https://portal.halden.example/x" } }),
        serde_json::json!({ "fields": { "customfield_10075": "2027-03-04T10:15:00.000+0000" } }),
        serde_json::json!({ "fields": { "customfield_10078": "2027-03-04" } }),
        serde_json::json!({ "fields": { "customfield_10051": { "accountId": "aisha-0005" } } }),
        serde_json::json!({ "update": { "customfield_10070": [{ "set": "BK-9001" }] } }),
        serde_json::json!({ "update": { "customfield_10071": [{ "set": 7.5 }] } }),
        serde_json::json!({ "update": { "customfield_10072": [{ "set": { "id": "102" } }] } }),
        serde_json::json!({ "fields": { "customfield_10072": null } }),
        serde_json::json!({ "fields": { "customfield_10073": null } }),
        serde_json::json!({ "update": { "customfield_10080": [{ "add": "urgent" }] } }),
        serde_json::json!({ "update": { "customfield_10073": [
            { "add": { "id": "203" } },
            { "remove": { "id": "201" } }
        ] } }),
    ] {
        client.update_issue_fields_once("HAL-1", &body).await.unwrap_or_else(|e| panic!("{body}: {e:?}"));
    }
    let hal = client.issue_with_attachments("HAL-1").await.unwrap().unwrap();
    assert_eq!(
        hal.custom_field_values.get("customfield_10072").cloned().unwrap_or(serde_json::Value::Null),
        serde_json::Value::Null
    );
    let fields = client
        .issue_field_values(
            "HAL-1",
            &[
                "customfield_10070".into(),
                "customfield_10072".into(),
                "customfield_10073".into(),
                "customfield_10080".into(),
                "customfield_10051".into(),
            ],
        )
        .await
        .unwrap();
    assert_eq!(fields["customfield_10070"], "BK-9001");
    assert!(fields["customfield_10072"].is_null());
    assert_eq!(fields["customfield_10073"], serde_json::json!([{ "id": "203", "value": "Environmental" }]));
    assert_eq!(fields["customfield_10080"], serde_json::json!(["scanner", "escalation", "urgent"]));
    assert_eq!(fields["customfield_10051"]["accountId"], "aisha-0005");
    client
        .update_issue_fields_once(
            "HAL-1",
            &serde_json::json!({ "update": { "customfield_10080": [{ "remove": "scanner" }] } }),
        )
        .await
        .unwrap();
    let fields = client.issue_field_values("HAL-1", &["customfield_10080".into()]).await.unwrap();
    assert_eq!(fields["customfield_10080"], serde_json::json!(["escalation", "urgent"]));

    // Malformed values and keys outside editmeta are rejected with field errors.
    for body in [
        serde_json::json!({ "fields": { "customfield_10070": 12 } }),
        serde_json::json!({ "fields": { "customfield_10071": "12" } }),
        serde_json::json!({ "fields": { "customfield_10072": "High" } }),
        serde_json::json!({ "fields": { "customfield_10072": { "id": "999" } } }),
        serde_json::json!({ "fields": { "customfield_10073": ["201"] } }),
        serde_json::json!({ "fields": { "customfield_10073": [{ "id": "999" }] } }),
        serde_json::json!({ "fields": { "customfield_10074": "not a link" } }),
        serde_json::json!({ "fields": { "customfield_10075": "2027-03-04T10:15:00" } }),
        serde_json::json!({ "fields": { "customfield_10075": "2027-03-04T10:15:00.000+00:00" } }),
        serde_json::json!({ "fields": { "customfield_10075": "2027-03-04T10:15:00.000Z" } }),
        serde_json::json!({ "fields": { "customfield_10078": "2027-02-30" } }),
        serde_json::json!({ "fields": { "customfield_10051": { "displayName": "Aisha" } } }),
        // Outside editmeta: read-only cascading select, hidden SLA and Tempo Account.
        serde_json::json!({ "fields": { "customfield_10076": { "id": "301" } } }),
        serde_json::json!({ "fields": { "customfield_10077": { "ongoing": false } } }),
        serde_json::json!({ "fields": { "io.tempo.jira__account": { "id": "1" } } }),
        // Malformed `update.set` values and unsupported add/remove are refused.
        serde_json::json!({ "update": { "customfield_10071": [{ "set": "not a number" }] } }),
        serde_json::json!({ "update": { "customfield_10075": [{ "set": "2027-03-04T10:15:00" }] } }),
        serde_json::json!({ "update": { "customfield_10070": [{ "add": "x" }] } }),
    ] {
        let error = client
            .update_issue_fields_once("HAL-1", &body)
            .await
            .expect_err("invalid custom field write must be rejected");
        assert!(matches!(error, JiraError::Http { status: 400, .. }), "{body}: {error:?}");
    }
    server.stop().await;
}
